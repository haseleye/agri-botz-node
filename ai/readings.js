const {config, SENSOR_VARIABLES} = require('./config');
const {sanitizeReadings} = require('./validators');
const {localDateParts} = require('./timeUtils');

/**
 * The last days of sensor readings of one gadget, from the data_logger collection (Variables only keeps the latest value).
 * loadReadings talks to Mongo; everything else here is pure and unit-tested.
 */

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

const round = (value, decimals = 2) => {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
};

// Needs the Mongo models, required here so the pure functions can be tested without them
const loadReadings = async (deviceId, now = new Date()) => {
    const Variables = require('../models/variables');
    const DataLoggers = require('../models/dataLoggers');

    const variables = await Variables.find({deviceId, name: {$in: SENSOR_VARIABLES}}, {_id: 1, name: 1}).lean();
    const nameById = new Map(variables.map((variable) => [variable._id, variable.name]));
    const since = new Date(now.getTime() - config.readiness.historyDays * DAY_MS);

    const rows = nameById.size === 0 ? [] : await DataLoggers
        .find({variableId: {$in: [...nameById.keys()]}, updatedAt: {$gte: since, $lte: now}}, {variableId: 1, value: 1, updatedAt: 1})
        .sort({updatedAt: 1})
        .lean();

    const byVariable = Object.fromEntries(SENSOR_VARIABLES.map((name) => [name, []]));
    rows.forEach((row) => {
        const name = nameById.get(row.variableId);
        if (name) byVariable[name].push({value: row.value, capturedAt: new Date(row.updatedAt)});
    });

    return sanitizeReadings(byVariable);
};

/**
 * AI may only run for a gadget with a soilMoisture reading in each of the last `windowDays` 24-hour windows.
 * Rolling windows (not calendar days), so no time zone is needed.
 */
const checkReadiness = (cleanReadings, now = new Date()) => {
    const moisture = cleanReadings.soilMoisture || [];
    const windows = [];

    for (let i = 0; i < config.readiness.windowDays; i++) {
        const to = now.getTime() - i * DAY_MS;
        const from = to - DAY_MS;
        windows.push(moisture.some((reading) => reading.capturedAt.getTime() > from && reading.capturedAt.getTime() <= to));
    }

    const missing = windows.filter((hasReading) => !hasReading).length;
    return {
        ok: missing === 0,
        windowsWithReadings: windows.length - missing,
        windowsRequired: windows.length,
        reason: missing === 0 ? '' : `soilMoisture has no reading in ${missing} of the last ${windows.length} days`,
    };
};

const stats = (values) => ({
    mean: round(values.reduce((sum, value) => sum + value, 0) / values.length),
    min: round(Math.min(...values)),
    max: round(Math.max(...values)),
});

/**
 * Compact summary for the prompt and the reuse comparison: per variable the 7-day mean/min/max, the mean of each local day,
 * the last readings and the 48-hour trend. Small on purpose (tokens), the raw series is never sent.
 */
const summarizeReadings = (cleanReadings, timeZone, now = new Date()) => {
    const summary = {};

    SENSOR_VARIABLES.forEach((name) => {
        const list = cleanReadings[name] || [];
        if (list.length === 0) {
            summary[name] = null;
            return;
        }

        const values = list.map((reading) => reading.value);
        const last = list[list.length - 1];

        const days = new Map();
        list.forEach((reading) => {
            const key = localDateParts(timeZone, reading.capturedAt).dateKey;
            if (!days.has(key)) days.set(key, []);
            days.get(key).push(reading.value);
        });

        const recent48 = list.filter((reading) => reading.capturedAt.getTime() > now.getTime() - 2 * DAY_MS).map((reading) => reading.value);
        const before48 = list.filter((reading) => reading.capturedAt.getTime() <= now.getTime() - 2 * DAY_MS).map((reading) => reading.value);
        const mean = (items) => items.reduce((sum, value) => sum + value, 0) / items.length;

        summary[name] = {
            count: list.length,
            latest: {value: round(last.value), at: last.capturedAt.toISOString()},
            ...stats(values),
            trend48h: recent48.length && before48.length ? round(mean(recent48) - mean(before48)) : null,
            daily: [...days.entries()].map(([date, dayValues]) => ({date, n: dayValues.length, ...stats(dayValues)})),
            recent: list.slice(-6).map((reading) => ({value: round(reading.value), at: reading.capturedAt.toISOString()})),
        };
    });

    return summary;
};

// What is stored in aiSchedules.inputs.sensorsReadings: the most recent readings of each variable, capped to keep the record small
const toStoredReadings = (cleanReadings, perVariable = 48) => Object.fromEntries(
    SENSOR_VARIABLES.map((name) => [name, (cleanReadings[name] || []).slice(-perVariable)
        .map((reading) => ({value: reading.value, capturedAt: reading.capturedAt}))])
);

const latestValue = (cleanReadings, name) => {
    const list = cleanReadings[name] || [];
    return list.length ? list[list.length - 1].value : undefined;
};

module.exports = {loadReadings, checkReadiness, summarizeReadings, toStoredReadings, latestValue};
