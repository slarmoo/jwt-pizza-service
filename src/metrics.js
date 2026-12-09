
const os = require('os');
const config = require('./config');

// Configuration
const METRICS_INTERVAL = 10000;
const ACTIVE_USER_WINDOW = 5 * 60 * 1000;
const DURATION_BUCKETS = [10, 50, 100, 250, 500, 1000, 5000];

// Metrics stored in memory.
const counters = new Map();
const gauges = new Map();
const histograms = new Map();
const activeUsers = new Map();

// Increment a cumulative counter.
function increment(name, attributes = {}, value = 1) {
    const key = JSON.stringify([name, attributes]);
    const current = counters.get(key) || { name, attributes, value: 0 };

    current.value += value;
    counters.set(key, current);
}

// Set a gauge value.
function setGauge(name, value, attributes = {}) {
    const key = JSON.stringify([name, attributes]);
    gauges.set(key, { name, attributes, value });
}

// Record a histogram observation.
function recordDuration(name, duration, attributes = {}) {
    const key = JSON.stringify([name, attributes]);

    let histogram = histograms.get(key);

    if (!histogram) {
        histogram = {
            name,
            attributes,
            count: 0,
            sum: 0,
            buckets: Array(DURATION_BUCKETS.length + 1).fill(0),
        };

        histograms.set(key, histogram);
    }

    histogram.count++;
    histogram.sum += duration;

    const bucket = DURATION_BUCKETS.findIndex(
        (limit) => duration <= limit
    );

    histogram.buckets[
        bucket === -1 ? DURATION_BUCKETS.length : bucket
    ]++;
}

// HTTP request tracking.
function requestTracker(req, res, next) {
    const start = process.hrtime.bigint();

    res.on('finish', () => {
        const endpoint = req.baseUrl + (req.route?.path || req.path);

        increment('http_requests', {
            method: req.method,
        });

        recordDuration(
            'service_endpoint_latency',
            Number(process.hrtime.bigint() - start) / 1e6,
            {
                method: req.method,
                endpoint,
            }
        );
    });

    next();
}

// Authentication tracking.
function authenticationAttempt(success) {
    increment('authentication_attempts', {
        result: success ? 'success' : 'failure',
    });
}

// Active user tracking.
function trackActiveUser(userId) {
    if (userId != null) {
        activeUsers.set(String(userId), Date.now());
    }
    throw Error(JSON.stringify(config.metrics)); //REMOVE
}

function userLoggedOut(userId) {
    if (userId != null) {
        activeUsers.delete(String(userId));
    }
    throw Error(JSON.stringify(config.metrics)); //REMOVE
}

// Pizza/order tracking.
function orderCreated(order) {
    const items = order.items || [];

    // Count individual pizzas, not orders.
    increment('pizzas_sold', {}, items.length);

    // Calculate the total revenue from the order.
    const revenue = items.reduce(
        (total, item) => total + Number(item.price || 0),
        0
    );

    increment('pizza_revenue', {}, revenue);
}

function pizzaCreationFailed() {
    increment('pizza_creation_failures');
}

// Start timing a pizza creation operation.
// Call the returned function when the operation finishes.
function pizzaCreationStarted() {
    const start = process.hrtime.bigint();

    return (success, order) => {
        const duration =
            Number(process.hrtime.bigint() - start) / 1e6;

        recordDuration('pizza_creation_latency', duration);

        if (success) {
            orderCreated(order);
        } else {
            pizzaCreationFailed();
        }
    };
}

// System metrics.
function getCpuUsagePercentage() {
    const cpuUsage = os.loadavg()[0] / os.cpus().length;
    return cpuUsage.toFixed(2) * 100;
}

function getMemoryUsagePercentage() {
    const totalMemory = os.totalmem();
    const freeMemory = os.freemem();
    const usedMemory = totalMemory - freeMemory;
    const memoryUsage = (usedMemory / totalMemory) * 100;
    return memoryUsage.toFixed(2);
}

// Convert attributes to OpenTelemetry format.
function createAttributes(attributes) {
    return Object.entries({
        ...attributes,
        source: config.metrics.source,
    }).map(([key, value]) => ({
        key,
        value: {
            stringValue: String(value),
        },
    }));
}

// Create a cumulative sum metric.
function createSumMetric(name, value, attributes = {}, unit = '1') {
    return {
        name,
        unit,
        sum: {
            dataPoints: [{
                [unit === '₿' ? 'asDouble' : 'asInt']:
                    unit === '₿' ? value : String(value),
                timeUnixNano: String(Date.now() * 1000000),
                attributes: createAttributes(attributes),
            }],
            aggregationTemporality: 'AGGREGATION_TEMPORALITY_CUMULATIVE',
            isMonotonic: true,
        },
    };
}

// Create a gauge metric.
function createGaugeMetric(name, value, attributes = {}, unit = '1') {
    return {
        name,
        unit,
        gauge: {
            dataPoints: [{
                asDouble: value,
                timeUnixNano: String(Date.now() * 1000000),
                attributes: createAttributes(attributes),
            }],
        },
    };
}

// Create a cumulative histogram metric.
function createHistogramMetric(histogram, unit = 'ms') {
    return {
        name: histogram.name,
        unit,
        histogram: {
            dataPoints: [{
                count: String(histogram.count),
                sum: histogram.sum,
                bucketCounts: histogram.buckets.map(String),
                explicitBounds: DURATION_BUCKETS,
                timeUnixNano: String(Date.now() * 1000000),
                attributes: createAttributes(histogram.attributes),
            }],
            aggregationTemporality: 'AGGREGATION_TEMPORALITY_CUMULATIVE',
        },
    };
}

// Send metrics to Grafana.
async function sendMetricToGrafana(metrics) {
    if (metrics.length === 0) return;

    const body = {
        resourceMetrics: [{
            scopeMetrics: [{
                metrics,
            }],
        }],
    };

    try {
        const response = await fetch(config.metrics.endpointUrl, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: {
                Authorization: `Bearer ${config.metrics.accountId}:${config.metrics.apiKey}`,
                'Content-Type': 'application/json',
            },
        });

        if (!response.ok) {
            throw new Error(`HTTP status: ${response.status}\n${await response.text()}`);
        }
    } catch (error) {
        console.error('Error pushing metrics:', error);
    }
}

// Periodically collect and send metrics.
const metricsInterval = setInterval(() => {
    const metrics = [];
    const now = Date.now();

    // Remove inactive users.
    for (const [userId, lastActivity] of activeUsers) {
        if (now - lastActivity > ACTIVE_USER_WINDOW) {
            activeUsers.delete(userId);
        }
    }

    // Update system and active user gauges.
    setGauge('active_users', activeUsers.size);
    setGauge('cpu_usage', getCpuUsagePercentage(), {}, '%');
    setGauge('memory_usage', getMemoryUsagePercentage(), {}, '%');

    // Send counters.
    for (const counter of counters.values()) {
        metrics.push(
            createSumMetric(
                counter.name,
                counter.value,
                counter.attributes,
                counter.name === 'pizza_revenue' ? '₿' : '1'
            )
        );
    }

    // Send gauges.
    for (const gauge of gauges.values()) {
        metrics.push(
            createGaugeMetric(
                gauge.name,
                gauge.value,
                gauge.attributes,
                gauge.name.includes('usage') ? '%' : '1'
            )
        );
    }

    // Send histograms.
    for (const histogram of histograms.values()) {
        metrics.push(createHistogramMetric(histogram));
    }

    sendMetricToGrafana(metrics);
}, METRICS_INTERVAL);

metricsInterval.unref();

module.exports = {
    requestTracker,
    authenticationAttempt,
    trackActiveUser,
    userLoggedOut,
    pizzaCreationStarted,
};
