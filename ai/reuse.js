const {config, SENSOR_VARIABLES} = require('./config');
const {haversineKm} = require('./geo');

/**
 * Reusing a stored record instead of calling the LLM.
 *
 * Mission 1 (GPS only): the nearest valid SENSOR record within X km and in the same time zone.
 * Mission 2: hard gates first (same crop, growth stage, soil type, emitter type, similar flow rate, same zone, close by, recent),
 *            then a weighted similarity of the 7-day sensor summaries.
 *
 * Rules for both: a record that was itself reused is never a source (errors must not travel in a chain), and the reused
 * schedules are validated again for the requesting gadget by the orchestrator. The thresholds are starting values, see config.js.
 *
 * pick* functions are pure (unit-tested); find* functions fetch the candidates from Mongo and call them.
 */

const DAY_MS = 24 * 3600 * 1000;

const clamp01 = (value) => Math.max(0, Math.min(1, value));

// Per variable: how different two gadgets' week looks, 0 (within tolerance) to 1 (at or beyond it)
const variableDistance = (rule, a, b) => {
    const gap = (x, y) => rule.relative !== undefined
        ? Math.abs(x - y) / Math.max(Math.abs(x), Math.abs(y), 1e-9) / rule.relative
        : Math.abs(x - y) / rule.tolerance;

    const meanDistance = clamp01(gap(a.mean, b.mean));
    if (Number.isFinite(a.trend48h) && Number.isFinite(b.trend48h)) {
        // A different 48-hour trend adds up to 0.3 on top of the level difference (it is a change, so it is compared in absolute terms)
        const scale = rule.relative !== undefined ? Math.max(Math.abs(a.mean), Math.abs(b.mean), 1e-9) * rule.relative : rule.tolerance;
        return clamp01(meanDistance + 0.3 * clamp01(Math.abs(a.trend48h - b.trend48h) / scale));
    }
    return meanDistance;
};

// {name: {mean, min, max, trend48h}} from a summarizeReadings result
const toFeatures = (summary) => Object.fromEntries(SENSOR_VARIABLES
    .filter((name) => summary && summary[name])
    .map((name) => [name, {mean: summary[name].mean, min: summary[name].min, max: summary[name].max, trend48h: summary[name].trend48h}]));

/**
 * Weighted distance between two feature sets over the variables both have.
 * @returns {{distance: number, compared: number}|null} null when too little can be compared or soilMoisture is missing on a side
 */
const similarityDistance = (featuresA, featuresB) => {
    let weighted = 0;
    let weightSum = 0;
    let compared = 0;

    for (const [name, rule] of Object.entries(config.similarity)) {
        const a = featuresA[name];
        const b = featuresB[name];
        if (!a || !b || !Number.isFinite(a.mean) || !Number.isFinite(b.mean)) continue;
        weighted += rule.weight * variableDistance(rule, a, b);
        weightSum += rule.weight;
        compared += 1;
    }

    if (compared < config.reuse.minComparableVariables || !featuresA.soilMoisture || !featuresB.soilMoisture) return null;
    return {distance: weighted / weightSum, compared};
};

const nearestWithin = (candidates, gps, maxKm) => candidates
    .map((record) => ({record, km: haversineKm(gps, {lat: record.inputs.gps.lat, long: record.inputs.gps.long})}))
    .filter((item) => item.km <= maxKm)
    .sort((x, y) => x.km - y.km);

const pickNearestSensorRecord = (candidates, gps, maxKm = config.reuse.sensorMaxKm) => {
    const nearest = nearestWithin(candidates, gps, maxKm)[0];
    return nearest ? {record: nearest.record, km: nearest.km} : null;
};

const pickBestIrrigationRecord = (candidates, {gps, features, literPerHourRate}) => {
    const maxKm = config.reuse.irrigationMaxKm;
    const flowTolerance = config.reuse.flowTolerance;
    let best = null;

    for (const {record, km} of nearestWithin(candidates, gps, maxKm)) {
        const profile = record.irrigationProfile || {};
        const otherFlow = profile.literPerHourRate;
        if (!Number.isFinite(otherFlow) || !Number.isFinite(literPerHourRate)) continue;
        if (Math.abs(otherFlow - literPerHourRate) / Math.max(otherFlow, literPerHourRate, 1e-9) > flowTolerance) continue;

        const similarity = similarityDistance(features, record.features || {});
        if (!similarity || similarity.distance > config.reuse.irrigationMaxDistance) continue;

        // Mostly the weather/soil similarity, a little the geographic distance
        const blended = 0.8 * similarity.distance + 0.2 * (km / maxKm);
        if (!best || blended < best.blended) best = {record, km, distance: similarity.distance, blended};
    }

    return best;
};

// ---------- Mongo candidates ----------

const baseFilter = (scheduleType, {now, statuses, timeZone}) => ({
    scheduleType,
    expiryAt: {$gt: now},
    source: {$ne: 'REUSED'},
    status: {$in: statuses},
    timezone: timeZone,
});

const withinRadius = (gps, km) => ({
    location: {$geoWithin: {$centerSphere: [[gps.long, gps.lat], km / 6371]}},
});

// statuses: ['APPLIED'], plus 'DRY_RUN' when the dry-run mode is on, so the reuse path can be exercised without writing anything
const findReusableSensorRecord = async ({gps, timeZone, now = new Date(), statuses = ['APPLIED'], excludeDeviceId}) => {
    const AiSchedules = require('../models/aiSchedules');
    const filter = {...baseFilter('SENSOR', {now, statuses, timeZone}), ...withinRadius(gps, config.reuse.sensorMaxKm)};
    if (excludeDeviceId) filter.deviceId = {$ne: excludeDeviceId};

    const candidates = await AiSchedules.find(filter).limit(200).lean();
    return pickNearestSensorRecord(candidates, gps);
};

const findReusableIrrigationRecord = async ({gps, timeZone, cropKey, growthStage, soilType, emitterType, literPerHourRate, features, now = new Date(), statuses = ['APPLIED'], excludeDeviceId}) => {
    const AiSchedules = require('../models/aiSchedules');
    const filter = {
        ...baseFilter('IRRIGATION', {now, statuses, timeZone}),
        ...withinRadius(gps, config.reuse.irrigationMaxKm),
        createdAt: {$gte: new Date(now.getTime() - config.reuse.irrigationMaxAgeDays * DAY_MS)},
        cropKey,
        'inputs.crop.growthStage': growthStage,
        'irrigationProfile.soilType': soilType,
        'irrigationProfile.emitterType': emitterType,
    };
    if (excludeDeviceId) filter.deviceId = {$ne: excludeDeviceId};

    const candidates = await AiSchedules.find(filter).limit(200).lean();
    return pickBestIrrigationRecord(candidates, {gps, features, literPerHourRate});
};

module.exports = {
    similarityDistance,
    toFeatures,
    pickNearestSensorRecord,
    pickBestIrrigationRecord,
    findReusableSensorRecord,
    findReusableIrrigationRecord,
};
