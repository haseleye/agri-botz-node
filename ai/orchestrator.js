const {config} = require('./config');
const {estimateIrrigatedArea} = require('./irrigationArea');
const {normalizeCropName} = require('./cropNormalizer');
const {isValidGps, roundGps, toGeoPoint} = require('./geo');
const {localDateParts, utcOffsetHours} = require('./timeUtils');
const {validateSensorPlan, validateIrrigationPlan, validateBuiltSchedules, saturationShiftDays} = require('./validators');
const {buildSensorSchedules, buildIrrigationSchedules} = require('./scheduleBuilder');
const {checkReadiness, summarizeReadings, toStoredReadings, latestValue} = require('./readings');
const {toFeatures} = require('./reuse');

/**
 * One mission for one gadget, in this order (the rolling "due" rule):
 *   1. the gadget's own unexpired record  -> nothing to do (a re-enable re-applies it for a sensor schedule)
 *   2. a nearby valid record of another gadget -> its plan is rebuilt for this gadget (no LLM call)
 *   3. the LLM -> validation -> schedule builder
 * then the 5 schedule variables are written and the record is saved. A record exists only after a successful write, so a
 * failure leaves the last good schedules in place and the next hourly retry finds the gadget still due.
 *
 * `deps` can be replaced in tests; by default everything is the real thing.
 */

const DAY_MS = 24 * 3600 * 1000;

const realDeps = () => ({
    AiSchedules: require('../models/aiSchedules'),
    Users: require('../models/users'),
    Variables: require('../models/variables'),
    loadReadings: require('./readings').loadReadings,
    getForecast: require('./weather').getForecast,
    ...require('./missions'),
    writeSchedules: require('./variableWriter').writeSchedules,
    ...require('./reuse'),
    now: () => new Date(),
});

const inFlight = new Set();

const statusesFor = (dryRun) => dryRun ? ['APPLIED', 'DRY_RUN'] : ['APPLIED'];
const recordStatus = (dryRun) => dryRun ? 'DRY_RUN' : 'APPLIED';

const periodKey = (deviceId, type, trigger, status, now) => ['STAGE_CHANGE', 'ADMIN'].includes(trigger)
    ? `${deviceId}|${type}|${trigger}|${now.getTime()}`                       // user/admin initiated: every request is its own period
    : `${deviceId}|${type}|${now.toISOString().slice(0, 10)}|${status}`;      // automatic: one per gadget, type, day and status

// ---------- gadget context ----------

/**
 * @param by {deviceId} or {gadgetId}
 * @returns the data a mission needs, or null when the gadget does not exist
 */
const loadGadgetContext = async (by, deps = realDeps()) => {
    const query = by.deviceId ? {'sites.gadgets.deviceId': by.deviceId} : {'sites.gadgets.id': by.gadgetId};
    const user = await deps.Users.findOne(query, {sites: 1, isActive: 1}).lean();
    if (!user) return null;

    for (const site of user.sites || []) {
        const gadget = (site.gadgets || []).find((item) => by.deviceId ? item.deviceId === by.deviceId : item.id === by.gadgetId);
        if (gadget) return buildContext(user, site, gadget, deps);
    }
    return null;
};

const buildContext = async (user, site, gadget, deps) => {
    const variables = await deps.Variables.find({deviceId: gadget.deviceId, name: {$in: ['gmtZone', 'isAiEnabled']}}, {name: 1, value: 1}).lean();
    const value = (name) => (variables.find((variable) => variable.name === name) || {}).value;

    return {
        userId: user._id.toString(),
        suspended: !!(user.isActive && user.isActive.isSuspended),
        siteActive: site.isActive !== false && !site.isTerminated,
        gadgetId: gadget.id,
        deviceId: gadget.deviceId,
        gps: gadget.gps && {lat: gadget.gps.lat, long: gadget.gps.long},
        crop: gadget.crop,
        irrigation: gadget.irrigation,
        timeZone: value('gmtZone'),
        isAiEnabled: value('isAiEnabled') === true,
    };
};

const timeInfo = (timeZone, now) => ({
    offsetHours: utcOffsetHours(timeZone, now),
    todayKey: localDateParts(timeZone, now).dateKey,
});

const latestRecord = (deps, deviceId, scheduleType, statuses, now, {unexpiredOnly}) => deps.AiSchedules
    .findOne({deviceId, scheduleType, status: {$in: statuses}, ...(unexpiredOnly ? {expiryAt: {$gt: now}} : {})})
    .sort({createdAt: -1})
    .lean();

const saveRecord = async (deps, doc) => {
    try {
        return await deps.AiSchedules.create(doc);
    }
    catch (err) {
        // Another server instance saved the same gadget, type and period a moment earlier: nothing to add
        if (err && err.code === 11000) return null;
        throw err;
    }
};

// A validated plan item back to the stored form (durationMinutes instead of seconds), so it can be validated again when reused
const toStoredScheduleItem = (item) => ({
    startTime: item.startTime,
    durationMinutes: item.seconds / 60,
    repeat: item.repeat,
    ...(item.repeat === 'week' ? {days: item.days} : {}),
    ...(item.repeat === 'once' ? {date: item.date} : {}),
});

const toStoredIrrigationPlan = (clean) => ({
    schedules: clean.schedules.map(toStoredScheduleItem),
    summary: clean.summary || '',
    reasoning: clean.reasoning || '',
});

// The model's reasoning is stored on the record, not inside the plan (the plan is what gets validated again when reused).
// A reused record has no reasoning of its own: sourceRecordId points to the record that has it.
const baseRecord = (ctx, {scheduleType, trigger, now, source, sourceRecordId, model, plan: planWithReasoning, thoughts, promptVersion, values, warnings, dryRun, expiryDays}) => {
    const {reasoning, ...plan} = planWithReasoning;
    const reused = source === 'REUSED';
    return {
    scheduleType,
    values,
    inputs: {gps: {lat: ctx.gps.lat, long: ctx.gps.long}},
    createdAt: now,
    expiryAt: new Date(now.getTime() + expiryDays * DAY_MS),
    gadgetId: ctx.gadgetId,
    deviceId: ctx.deviceId,
    userId: ctx.userId,
    trigger,
    source,
    sourceRecordId: sourceRecordId ? String(sourceRecordId) : undefined,
    timezone: ctx.timeZone,
    status: recordStatus(dryRun),
    location: toGeoPoint(ctx.gps),
    plan,
    summary: plan.summary || '',
    reasoning: reused || !reasoning ? undefined : reasoning,
    modelThoughts: reused || !thoughts ? undefined : thoughts,
    promptVersion: reused ? undefined : promptVersion,
    model,
    validation: {passed: true, warnings: warnings || []},
    periodKey: periodKey(ctx.deviceId, scheduleType, trigger, recordStatus(dryRun), now),
    };
};

const skipped = (reason, extra = {}) => ({action: 'SKIPPED', reason, ...extra});

// ---------- Mission 1: sensor schedule ----------

const processSensorMission = async (ctx, {trigger, force = false, dryRun = config.dryRun, deps = realDeps()} = {}) => {
    const now = deps.now();
    const statuses = statusesFor(dryRun);

    if (!isValidGps(ctx.gps)) return skipped('NO_GPS');
    if (!ctx.timeZone) return skipped('NO_TIMEZONE');

    const {offsetHours, todayKey} = timeInfo(ctx.timeZone, now);
    const buildFor = (plan) => buildSensorSchedules(plan, {todayKey, offsetHours});

    // 1. own record
    const own = await latestRecord(deps, ctx.deviceId, 'SENSOR', statuses, now, {unexpiredOnly: true});
    if (own && !(force && trigger !== 'ENABLE')) {
        if (trigger !== 'ENABLE') return skipped('NOT_DUE');

        // Re-enabling AI: the AI owns the sensor schedules again, so the stored plan is applied again with fresh dates
        const checked = validateSensorPlan(own.plan);
        if (!checked.ok) return skipped('OWN_RECORD_INVALID', {errors: checked.errors});
        const values = buildFor(checked.plan);
        const written = await deps.writeSchedules({deviceId: ctx.deviceId, kind: 'SENSOR', values, dryRun});
        return written.ok ? {action: 'REAPPLIED', changed: written.changed} : {action: 'FAILED', reason: 'WRITE_FAILED', detail: written};
    }

    // 2. a nearby record
    let source = null;
    const nearby = await deps.findReusableSensorRecord({gps: ctx.gps, timeZone: ctx.timeZone, now, statuses, excludeDeviceId: ctx.deviceId});
    if (nearby) {
        const checked = validateSensorPlan(nearby.record.plan);
        if (checked.ok) source = {source: 'REUSED', sourceRecordId: nearby.record._id, model: undefined, plan: checked.plan, warnings: checked.warnings, km: nearby.km};
    }

    // 3. the LLM
    if (!source) {
        try {
            const mission = await deps.runSensorMission({gps: roundGps(ctx.gps, config.gpsDecimals), timeZone: ctx.timeZone, offsetHours, todayKey});
            source = {source: mission.source, model: mission.model, plan: mission.plan, warnings: mission.warnings, thoughts: mission.thoughts, promptVersion: mission.promptVersion};
        }
        catch (err) {
            return {action: 'FAILED', reason: 'MISSION_FAILED', errors: err.errors || [err.message]};
        }
    }

    const values = buildFor(source.plan);
    const built = validateBuiltSchedules(values, 'SENSOR');
    if (!built.ok) return {action: 'FAILED', reason: 'BUILT_INVALID', errors: built.errors};

    const written = await deps.writeSchedules({deviceId: ctx.deviceId, kind: 'SENSOR', values, dryRun});
    if (!written.ok) return {action: 'FAILED', reason: 'WRITE_FAILED', detail: written};

    await saveRecord(deps, baseRecord(ctx, {
        scheduleType: 'SENSOR', trigger, now, values, dryRun,
        source: source.source, sourceRecordId: source.sourceRecordId, model: source.model,
        plan: source.plan, thoughts: source.thoughts, promptVersion: source.promptVersion, warnings: source.warnings, expiryDays: config.expiryDays.SENSOR,
    }));

    return {action: source.source === 'REUSED' ? 'REUSED' : 'GENERATED', source: source.source, changed: written.changed, dryRun};
};

// ---------- Mission 2: irrigation schedule ----------

/**
 * @param force true for a growth-stage change: a new plan is made even though an unexpired one exists
 */
const processIrrigationMission = async (ctx, {trigger, force = false, dryRun = config.dryRun, deps = realDeps()} = {}) => {
    const now = deps.now();
    const statuses = statusesFor(dryRun);

    if (!isValidGps(ctx.gps)) return skipped('NO_GPS');
    if (!ctx.timeZone) return skipped('NO_TIMEZONE');

    const emitter = ctx.irrigation && ctx.irrigation.emitter;
    const crop = ctx.crop;
    if (!crop || !crop.name || !Number.isInteger(crop.growthStage) || !Number.isInteger(crop.soilType)
        || !emitter || !Number.isInteger(emitter.emitterType) || !(emitter.count > 0) || !(emitter.literPerHourRate > 0)) {
        return skipped('MISSING_PROFILE');
    }

    const own = await latestRecord(deps, ctx.deviceId, 'IRRIGATION', statuses, now, {unexpiredOnly: true});
    if (own && !force) return skipped('NOT_DUE');

    // Readings: soilMoisture in each of the last 3 days is the minimum
    const {clean, dropped} = await deps.loadReadings(ctx.deviceId, now);
    const readiness = checkReadiness(clean, now);
    if (!readiness.ok) return skipped('NOT_ENOUGH_READINGS', {detail: readiness.reason});

    const {offsetHours, todayKey} = timeInfo(ctx.timeZone, now);
    const summary = summarizeReadings(clean, ctx.timeZone, now);
    const features = toFeatures(summary);
    const startOffsetDays = saturationShiftDays(latestValue(clean, 'soilMoisture'));
    const normalizedCrop = normalizeCropName(crop.name);
    if (!normalizedCrop.name) return skipped('MISSING_PROFILE');

    const buildFor = (plan) => buildIrrigationSchedules(plan, {todayKey, offsetHours, startOffsetDays});
    const coverage = estimateIrrigatedArea({emitterType: emitter.emitterType, literPerHourRate: emitter.literPerHourRate, count: emitter.count, soilType: crop.soilType});

    // 2. a nearby record with a similar week
    let source = null;
    let forecastSeen;                                  // stays undefined when the plan is reused (no forecast was used)
    const nearby = await deps.findReusableIrrigationRecord({
        gps: ctx.gps, timeZone: ctx.timeZone, cropKey: normalizedCrop.key, growthStage: crop.growthStage, soilType: crop.soilType,
        emitterType: emitter.emitterType, literPerHourRate: emitter.literPerHourRate, features, now, statuses, excludeDeviceId: ctx.deviceId,
    });
    if (nearby) {
        // Runs on a date that has already passed cannot be repeated, the rest of the plan is checked again for this gadget
        const stored = nearby.record.plan && Array.isArray(nearby.record.plan.schedules) ? nearby.record.plan.schedules : [];
        const stillValid = stored.filter((item) => item.repeat !== 'once' || item.date >= todayKey);
        const checked = stillValid.length ? validateIrrigationPlan({schedules: stillValid, summary: nearby.record.plan.summary}, {todayKey}) : null;
        if (checked && checked.ok) {
            source = {source: 'REUSED', sourceRecordId: nearby.record._id, plan: checked.plan, warnings: checked.warnings};
        }
    }

    // 3. the LLM (the strong model, one more try with the reasons if its first answer is rejected)
    if (!source) {
        const weather = await deps.getForecast(ctx.gps);
        forecastSeen = weather || {unavailable: true};
        const previous = await latestRecord(deps, ctx.deviceId, 'IRRIGATION', statuses, now, {unexpiredOnly: false});
        try {
            const mission = await deps.runIrrigationMission({
                gps: roundGps(ctx.gps, config.gpsDecimals),
                timeZone: ctx.timeZone, offsetHours, todayKey,
                crop: {name: normalizedCrop.name, growthStage: crop.growthStage},
                soilType: crop.soilType,
                irrigation: {emitterType: emitter.emitterType, count: emitter.count, literPerHourRate: emitter.literPerHourRate, pipeSizeInInch: ctx.irrigation.pipeSizeInInch, coverage},
                summary, weather,
                latestMoisture: latestValue(clean, 'soilMoisture'),     // for the safety check only, the model reads it from the summary
                previousPlan: previous && previous.plan ? {madeOn: previous.createdAt, schedules: previous.plan.schedules} : null,
            });
            source = {source: mission.source, model: mission.model, plan: mission.plan, warnings: mission.warnings, thoughts: mission.thoughts, promptVersion: mission.promptVersion};
        }
        catch (err) {
            return {action: 'FAILED', reason: 'MISSION_FAILED', errors: err.errors || [err.message]};
        }
    }

    const values = buildFor(source.plan);
    const built = validateBuiltSchedules(values, 'IRRIGATION');
    if (!built.ok) return {action: 'FAILED', reason: 'BUILT_INVALID', errors: built.errors};

    const written = await deps.writeSchedules({deviceId: ctx.deviceId, kind: 'IRRIGATION', values, dryRun});
    if (!written.ok) return {action: 'FAILED', reason: 'WRITE_FAILED', detail: written};

    const storedPlan = toStoredIrrigationPlan(source.plan);
    const record = baseRecord(ctx, {
        scheduleType: 'IRRIGATION', trigger, now, values, dryRun,
        source: source.source, sourceRecordId: source.sourceRecordId, model: source.model,
        plan: storedPlan, thoughts: source.thoughts, promptVersion: source.promptVersion, warnings: source.warnings, expiryDays: config.expiryDays.IRRIGATION,
    });
    record.inputs.crop = {name: normalizedCrop.name, growthStage: crop.growthStage};
    record.inputs.sensorsReadings = toStoredReadings(clean);
    if (forecastSeen !== undefined) record.inputs.weather = forecastSeen;
    record.cropKey = normalizedCrop.key;
    record.irrigationProfile = {
        soilType: crop.soilType, emitterType: emitter.emitterType, literPerHourRate: emitter.literPerHourRate,
        count: emitter.count, pipeSizeInInch: ctx.irrigation.pipeSizeInInch,
        ...(coverage ? {estimatedWettedAreaM2: coverage.wettedAreaM2, estimatedServedAreaM2: coverage.servedAreaM2} : {}),
    };
    record.features = features;
    await saveRecord(deps, record);

    return {action: source.source === 'REUSED' ? 'REUSED' : 'GENERATED', source: source.source, changed: written.changed, shiftedByDays: startOffsetDays, droppedReadings: dropped, dryRun};
};

// ---------- guards ----------

// One mission at a time per gadget in this process (the enable trigger and the nightly job must not overlap)
const withGadgetLock = async (deviceId, task) => {
    if (inFlight.has(deviceId)) return skipped('BUSY');
    inFlight.add(deviceId);
    try {
        return await task();
    }
    finally {
        inFlight.delete(deviceId);
    }
};

module.exports = {
    loadGadgetContext,
    processSensorMission,
    processIrrigationMission,
    buildContext,
    withGadgetLock,
    toStoredIrrigationPlan,
    realDeps,
};
