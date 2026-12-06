const {config} = require('./config');
const {normalizeCropName} = require('./cropNormalizer');
const {checkReadiness} = require('./readings');
const orchestrator = require('./orchestrator');

/**
 * Everything that starts a mission:
 *   - the readiness gate used by updateVariable before AI can be enabled
 *   - AI enabled from the app        -> Mission 1 now (fire and forget)
 *   - crop name / growth stage / soil type changed -> Mission 2 now (debounced)
 *   - the nightly job and the hourly retry (the same scan, see runCycle)
 *   - the admin trigger
 * Every entry point stops at the kill switch (AI_ENABLED=false).
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[AI]', ...args);

// ---------- readiness gate (updateVariable) ----------

/**
 * @returns {{ok: boolean, reason: string}} AI may be enabled only with a soilMoisture reading in each of the last 3 days
 */
const checkAiReadiness = async (deviceId, deps = orchestrator.realDeps()) => {
    const {loadReadings} = require('./readings');
    const {clean} = await (deps.loadReadings || loadReadings)(deviceId, deps.now ? deps.now() : new Date());
    const readiness = checkReadiness(clean, deps.now ? deps.now() : new Date());
    return {ok: readiness.ok, reason: readiness.reason};
};

// ---------- enable ----------

// Called after isAiEnabled was set to true. Never throws, never blocks the response of the app.
const onAiEnabled = (deviceId) => {
    if (!config.enabled) return Promise.resolve();

    return orchestrator.withGadgetLock(deviceId, async () => {
        const ctx = await orchestrator.loadGadgetContext({deviceId});
        if (!ctx) return;
        const result = await orchestrator.processSensorMission(ctx, {trigger: 'ENABLE'});
        log('enable', deviceId, JSON.stringify(result));
    }).catch((err) => log('enable failed for', deviceId, err.message));
};

// ---------- crop changed ----------

const pendingCropRuns = new Map();

const cropSignature = (crop) => crop ? `${normalizeCropName(crop.name).key}|${crop.growthStage}|${crop.soilType}` : '';

const irrigationSignature = (irrigation) => irrigation && irrigation.emitter
    ? `${irrigation.emitter.emitterType}|${irrigation.emitter.count}|${irrigation.emitter.literPerHourRate}|${irrigation.pipeSizeInInch}`
    : '';

// Crop and irrigation edits share one timer per gadget: several edits in a row (in either dialog section) become one run, a minute after the last one
const scheduleIrrigationRun = (gadgetId, label) => {
    if (pendingCropRuns.has(gadgetId)) clearTimeout(pendingCropRuns.get(gadgetId));

    const timer = setTimeout(async () => {
        pendingCropRuns.delete(gadgetId);
        try {
            const ctx = await orchestrator.loadGadgetContext({gadgetId});
            if (!ctx || !ctx.isAiEnabled) return;
            const result = await orchestrator.withGadgetLock(ctx.deviceId, () =>
                orchestrator.processIrrigationMission(ctx, {trigger: 'STAGE_CHANGE', force: true}));
            log(label, ctx.deviceId, JSON.stringify(result));
        }
        catch (err) {
            log(`${label} run failed for`, gadgetId, err.message);
        }
    }, config.stageChangeDebounceMs);

    if (timer.unref) timer.unref();
    pendingCropRuns.set(gadgetId, timer);
};

// Called after the crop of a gadget was saved (name, growth stage or soil type changed)
const onCropChanged = ({gadgetId, before, after}) => {
    if (!config.enabled) return;
    if (cropSignature(before) === cropSignature(after)) return;
    scheduleIrrigationRun(gadgetId, 'crop changed');
};

// Called after the irrigation data of a gadget was saved (emitter type, count, flow rate or pipe size changed)
const onIrrigationChanged = ({gadgetId, before, after}) => {
    if (!config.enabled) return;
    if (irrigationSignature(before) === irrigationSignature(after)) return;
    scheduleIrrigationRun(gadgetId, 'irrigation changed');
};

// ---------- nightly job and hourly retry ----------

let cycleRunning = false;

// Gadgets with AI on, of users that are not suspended, in active and not terminated sites
const collectAiGadgets = async (deps) => {
    const aiVariables = await deps.Variables.find({name: 'isAiEnabled', value: true}, {deviceId: 1}).lean();
    const aiDevices = new Set(aiVariables.map((variable) => variable.deviceId));
    if (aiDevices.size === 0) return [];

    const found = [];
    const users = deps.Users.find({'isActive.isSuspended': {$ne: true}, 'sites.gadgets.deviceId': {$in: [...aiDevices]}}, {sites: 1, isActive: 1}).lean().cursor();

    for await (const user of users) {
        for (const site of user.sites || []) {
            if (site.isTerminated || site.isActive === false) continue;
            for (const gadget of site.gadgets || []) {
                if (aiDevices.has(gadget.deviceId)) found.push({user, site, gadget});
            }
        }
    }
    return found;
};

/**
 * One pass over all AI-enabled gadgets. Run by the nightly job (trigger NIGHTLY) and every hour (trigger RETRY):
 * a gadget is processed only when "due" (no unexpired record of that type), so the hourly pass costs one query per gadget
 * and simply retries what failed. Missions run one gadget at a time with a small pause.
 */
const runCycle = async (trigger, deps = orchestrator.realDeps()) => {
    if (!config.enabled) return {skipped: 'KILL_SWITCH'};
    if (cycleRunning) return {skipped: 'ALREADY_RUNNING'};
    cycleRunning = true;

    const counts = {};
    const count = (mission, result) => {
        const key = `${mission}:${result.action}${result.reason ? `(${result.reason})` : ''}`;
        counts[key] = (counts[key] || 0) + 1;
    };

    try {
        const gadgets = await collectAiGadgets(deps);

        for (const {user, site, gadget} of gadgets) {
            try {
                const ctx = await orchestrator.buildContext(user, site, gadget, deps);
                const result = await orchestrator.withGadgetLock(ctx.deviceId, async () => {
                    const sensor = await orchestrator.processSensorMission(ctx, {trigger, deps});
                    const irrigation = await orchestrator.processIrrigationMission(ctx, {trigger, deps});
                    return {sensor, irrigation};
                });
                if (result.sensor) {
                    count('sensor', result.sensor);
                    count('irrigation', result.irrigation);
                }
                else {
                    count('gadget', result);
                }
            }
            catch (err) {
                counts.errors = (counts.errors || 0) + 1;
                log('cycle error for gadget', gadget.deviceId, err.message);
            }
            await sleep(config.job.gadgetDelayMs);
        }

        log(`${trigger} cycle finished`, JSON.stringify({gadgets: gadgets.length, ...counts}));
        return {gadgets: gadgets.length, counts};
    }
    finally {
        cycleRunning = false;
    }
};

// ---------- admin ----------

/**
 * Runs missions for one gadget now, ignoring whether it is due and whether AI is enabled on it.
 * @param mission 'SENSOR' | 'IRRIGATION' | 'BOTH'
 * @param dryRun overrides AI_DRY_RUN for this call: no Arduino Cloud writes, the record is saved with status DRY_RUN
 */
const runForGadget = async ({deviceId, mission = 'BOTH', dryRun, force = true}) => {
    const ctx = await orchestrator.loadGadgetContext({deviceId});
    if (!ctx) return {error: 'GADGET_NOT_FOUND'};

    const options = {trigger: 'ADMIN', force, ...(dryRun === undefined ? {} : {dryRun})};
    const out = {};
    const locked = await orchestrator.withGadgetLock(deviceId, async () => {
        if (mission === 'SENSOR' || mission === 'BOTH') out.sensor = await orchestrator.processSensorMission(ctx, options);
        if (mission === 'IRRIGATION' || mission === 'BOTH') out.irrigation = await orchestrator.processIrrigationMission(ctx, options);
        return true;
    });
    return locked === true ? out : locked;
};

module.exports = {checkAiReadiness, onAiEnabled, onCropChanged, onIrrigationChanged, runCycle, runForGadget, collectAiGadgets};
