const {config} = require('../ai/config');
const test = require('node:test');
const assert = require('node:assert/strict');
const {createScheduleMask} = require('./helpers');
const orchestrator = require('../ai/orchestrator');

// createScheduleMask is exported by iotCloud.js at runtime; the schedule builder requires it lazily, so the test provides it
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === '../controllers/iotCloud') return {createScheduleMask};
    return originalLoad.apply(this, arguments);
};

const NOW = new Date('2026-12-06T10:00:00Z');   // 12:00 in Cairo, a Sunday

// An in-memory aiSchedules collection that understands the few filters the orchestrator uses
class FakeAiSchedules {
    constructor() { this.docs = []; this.nextId = 1; }
    findOne(query) {
        const matches = this.docs.filter((d) => d.deviceId === query.deviceId && d.scheduleType === query.scheduleType
            && query.status.$in.includes(d.status) && (!query.expiryAt || d.expiryAt > query.expiryAt.$gt));
        const chain = {sort: () => { matches.sort((a, b) => b.createdAt - a.createdAt); return chain; }, lean: async () => matches[0] || null};
        return chain;
    }
    async create(doc) {
        if (this.docs.some((d) => d.periodKey === doc.periodKey)) { const e = new Error('dup'); e.code = 11000; throw e; }
        const saved = {...doc, _id: `rec${this.nextId++}`};
        this.docs.push(saved);
        return saved;
    }
}

const ctxBase = () => ({
    userId: 'u1', gadgetId: 'g1', deviceId: 'dev1', gps: {lat: 30.04449, long: 31.23571}, timeZone: 'Africa/Cairo', isAiEnabled: true,
    crop: {name: 'Tomatoes', growthStage: 4, soilType: 2},
    irrigation: {emitter: {emitterType: 2, count: 10, literPerHourRate: 30}, pipeSizeInInch: 0.5},
});

const makeDeps = (overrides = {}) => {
    const calls = {sensorMission: [], irrigationMission: [], writes: [], forecast: 0};
    const deps = {
        AiSchedules: new FakeAiSchedules(),
        now: () => NOW,
        findReusableSensorRecord: async () => null,
        findReusableIrrigationRecord: async () => null,
        runSensorMission: async (input) => { calls.sensorMission.push(input); return {plan: {schedules: [{repeat: 'day', time: '06:00'}, {repeat: 'day', time: '18:00'}], summary: 's'}, source: 'Light LLM', model: config.groq.lightModel, warnings: []}; },
        runIrrigationMission: async (input) => { calls.irrigationMission.push(input); return {plan: {schedules: [{startTime: '06:00', repeat: 'week', days: ['Mon', 'Tue', 'Wed'], seconds: 1200}], summary: 'i'}, source: 'Strong LLM', model: config.groq.strongModel, warnings: []}; },
        writeSchedules: async (args) => { calls.writes.push(args); return {ok: true, changed: args.values.length}; },
        loadReadings: async () => ({clean: readings(), dropped: {}}),
        getForecast: async () => { calls.forecast += 1; return null; },
        ...overrides,
    };
    return {deps, calls};
};

const readings = (moisture = 45) => {
    const mk = (hoursAgo, value) => ({value, capturedAt: new Date(NOW.getTime() - hoursAgo * 3600 * 1000)});
    const list = (v) => [mk(60, v), mk(36, v), mk(12, v)];
    return {soilMoisture: list(moisture), soilN: list(100), soilP: list(30), soilK: list(150), soilPh: list(6.5), soilEc: list(900), soilTemp: list(22), airTemp: list(27), airHumidity: list(50)};
};

test('sensor: LLM path, record saved, second run is not due', async () => {
    const {deps, calls} = makeDeps();
    const first = await orchestrator.processSensorMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    assert.equal(first.action, 'GENERATED');
    assert.equal(calls.writes.length, 1);
    assert.equal(calls.writes[0].kind, 'SENSOR');
    assert.equal(calls.writes[0].values.length, 2);
    assert.deepEqual(calls.sensorMission[0].gps, {lat: 30.04, long: 31.24});        // rounded before it leaves
    const record = deps.AiSchedules.docs[0];
    assert.equal(record.source, 'Light LLM');
    assert.equal(record.status, 'APPLIED');
    assert.equal(record.timezone, 'Africa/Cairo');
    assert.deepEqual(record.location.coordinates, [31.23571, 30.04449]);              // the stored GPS stays exact
    assert.equal(record.expiryAt.getTime() - record.createdAt.getTime(), 30 * 24 * 3600 * 1000);

    const second = await orchestrator.processSensorMission(ctxBase(), {trigger: 'RETRY', deps});
    assert.deepEqual([second.action, second.reason], ['SKIPPED', 'NOT_DUE']);
    assert.equal(calls.sensorMission.length, 1);
});

test('sensor: re-enable re-applies the own record without the LLM', async () => {
    const {deps, calls} = makeDeps();
    await orchestrator.processSensorMission(ctxBase(), {trigger: 'ENABLE', deps});
    const again = await orchestrator.processSensorMission(ctxBase(), {trigger: 'ENABLE', deps});
    assert.equal(again.action, 'REAPPLIED');
    assert.equal(calls.sensorMission.length, 1);
    assert.equal(calls.writes.length, 2);
    assert.equal(deps.AiSchedules.docs.length, 1);
});

test('sensor: a nearby record is reused, validated again, and remembered as REUSED', async () => {
    const donor = {_id: 'donor1', plan: {schedules: [{repeat: 'day', time: '07:00'}], summary: 'x'}};
    const {deps, calls} = makeDeps({findReusableSensorRecord: async () => ({record: donor, km: 3})});
    const result = await orchestrator.processSensorMission(ctxBase(), {trigger: 'ENABLE', deps});
    assert.equal(result.action, 'REUSED');
    assert.equal(calls.sensorMission.length, 0);
    assert.equal(deps.AiSchedules.docs[0].source, 'REUSED');
    assert.equal(deps.AiSchedules.docs[0].sourceRecordId, 'donor1');
});

test('sensor: a corrupt donor plan is not reused, the LLM is asked instead', async () => {
    const donor = {_id: 'bad', plan: {schedules: [{repeat: 'hour'}]}};
    const {deps, calls} = makeDeps({findReusableSensorRecord: async () => ({record: donor, km: 1})});
    const result = await orchestrator.processSensorMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    assert.equal(result.action, 'GENERATED');
    assert.equal(calls.sensorMission.length, 1);
});

test('sensor: a failed mission or a failed write saves nothing, so the retry finds the gadget due', async () => {
    const failing = makeDeps({runSensorMission: async () => { throw Object.assign(new Error('x'), {errors: ['bad']}); }});
    const r1 = await orchestrator.processSensorMission(ctxBase(), {trigger: 'NIGHTLY', deps: failing.deps});
    assert.deepEqual([r1.action, r1.reason], ['FAILED', 'MISSION_FAILED']);
    assert.equal(failing.deps.AiSchedules.docs.length, 0);

    const writeFails = makeDeps({writeSchedules: async () => ({ok: false, error: 'arduino down'})});
    const r2 = await orchestrator.processSensorMission(ctxBase(), {trigger: 'NIGHTLY', deps: writeFails.deps});
    assert.deepEqual([r2.action, r2.reason], ['FAILED', 'WRITE_FAILED']);
    assert.equal(writeFails.deps.AiSchedules.docs.length, 0);
});

test('sensor: dry run writes nothing real, saves a DRY_RUN record and does not satisfy a real run', async () => {
    const {deps, calls} = makeDeps();
    const dry = await orchestrator.processSensorMission(ctxBase(), {trigger: 'ADMIN', dryRun: true, deps});
    assert.equal(dry.dryRun, true);
    assert.equal(calls.writes[0].dryRun, true);
    assert.equal(deps.AiSchedules.docs[0].status, 'DRY_RUN');

    const real = await orchestrator.processSensorMission(ctxBase(), {trigger: 'NIGHTLY', dryRun: false, deps});
    assert.equal(real.action, 'GENERATED');
    assert.equal(deps.AiSchedules.docs.length, 2);
});

test('sensor: no GPS or no time zone is skipped', async () => {
    const {deps} = makeDeps();
    assert.equal((await orchestrator.processSensorMission({...ctxBase(), gps: {lat: 0, long: 0}}, {trigger: 'ENABLE', deps})).reason, 'NO_GPS');
    assert.equal((await orchestrator.processSensorMission({...ctxBase(), timeZone: undefined}, {trigger: 'ENABLE', deps})).reason, 'NO_TIMEZONE');
});

test('irrigation: LLM path with a normalised crop, builds weekly schedules, saves the full record', async () => {
    const {deps, calls} = makeDeps();
    const result = await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    assert.equal(result.action, 'GENERATED');

    const input = calls.irrigationMission[0];
    assert.equal(input.crop.name, 'tomato');                       // "Tomatoes" normalised
    assert.deepEqual(input.gps, {lat: 30.04, long: 31.24});
    assert.equal(input.irrigation.count, 10);

    const {values} = calls.writes[0];
    assert.equal(calls.writes[0].kind, 'IRRIGATION');
    assert.equal(values[0].len, 1200);
    assert.equal(values[0].msk, createScheduleMask('week', 1, ['Mon', 'Tue', 'Wed']));
    assert.equal(new Date(values[0].frm * 1000).toISOString(), '2026-12-06T04:00:00.000Z');

    const record = deps.AiSchedules.docs[0];
    assert.equal(record.cropKey, 'tomato');
    assert.equal(record.irrigationProfile.soilType, 2);
    assert.equal(record.inputs.sensorsReadings.soilMoisture.length, 3);
    assert.ok(record.features.soilMoisture);
    assert.equal(record.expiryAt.getTime() - record.createdAt.getTime(), 7 * 24 * 3600 * 1000);
    assert.equal(record.plan.schedules[0].durationMinutes, 20);
});

test('irrigation: not due while a record is valid, forced run (growth stage change) goes through', async () => {
    const {deps, calls} = makeDeps();
    await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    const notDue = await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'RETRY', deps});
    assert.equal(notDue.reason, 'NOT_DUE');
    const forced = await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'STAGE_CHANGE', force: true, deps});
    assert.equal(forced.action, 'GENERATED');
    assert.equal(calls.irrigationMission.length, 2);
    assert.equal(deps.AiSchedules.docs.length, 2);                 // stage-change periods never collide
    assert.ok(calls.irrigationMission[1].previousPlan);            // the new plan sees the last one
});

test('irrigation: too few readings, or soilMoisture missing, is skipped before any LLM call', async () => {
    const lacking = readings();
    lacking.soilMoisture = lacking.soilMoisture.slice(1);          // oldest window empty
    const {deps, calls} = makeDeps({loadReadings: async () => ({clean: lacking, dropped: {}})});
    const result = await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    assert.deepEqual([result.action, result.reason], ['SKIPPED', 'NOT_ENOUGH_READINGS']);
    assert.equal(calls.irrigationMission.length, 0);
    assert.equal(calls.forecast, 0);
});

test('irrigation: saturated soil moves the first run to tomorrow, the week is not cancelled', async () => {
    const {deps, calls} = makeDeps({loadReadings: async () => ({clean: readings(95), dropped: {}})});
    const result = await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    assert.equal(result.shiftedByDays, 1);
    assert.equal(new Date(calls.writes[0].values[0].frm * 1000).toISOString(), '2026-12-07T04:00:00.000Z');
});

test('irrigation: missing crop, soil, emitter or flow data is skipped', async () => {
    const {deps} = makeDeps();
    const cases = [
        {crop: undefined},
        {crop: {name: 'tomato', growthStage: 4}},                                  // no soil type
        {irrigation: {pipeSizeInInch: 1}},                                         // no emitter
        {irrigation: {emitter: {emitterType: 6, count: 5, literPerHourRate: 0}}},  // custom without flow
    ];
    for (const patch of cases) {
        const result = await orchestrator.processIrrigationMission({...ctxBase(), ...patch}, {trigger: 'NIGHTLY', deps});
        assert.equal(result.reason, 'MISSING_PROFILE', JSON.stringify(patch));
    }
});

test('irrigation: a nearby week is reused: plan rebuilt for this gadget, past one-off dates dropped, no LLM or weather call', async () => {
    const donor = {_id: 'donor2', plan: {schedules: [
        {startTime: '06:00', durationMinutes: 15, repeat: 'week', days: ['Tue', 'Thu']},
        {startTime: '18:00', durationMinutes: 10, repeat: 'once', date: '2026-12-02'},      // already in the past
    ], summary: 'donor'}};
    const {deps, calls} = makeDeps({findReusableIrrigationRecord: async () => ({record: donor, km: 2, distance: 0.1})});
    const result = await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    assert.equal(result.action, 'REUSED');
    assert.equal(calls.irrigationMission.length, 0);
    assert.equal(calls.forecast, 0);
    assert.equal(calls.writes[0].values.length, 1);
    assert.equal(calls.writes[0].values[0].len, 900);
    assert.equal(deps.AiSchedules.docs[0].source, 'REUSED');
    assert.equal(deps.AiSchedules.docs[0].sourceRecordId, 'donor2');
});

test('irrigation: a donor whose plan has only expired one-offs falls back to the LLM', async () => {
    const donor = {_id: 'donor3', plan: {schedules: [{startTime: '06:00', durationMinutes: 15, repeat: 'once', date: '2026-12-01'}]}};
    const {deps, calls} = makeDeps({findReusableIrrigationRecord: async () => ({record: donor, km: 2, distance: 0.1})});
    const result = await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    assert.equal(result.action, 'GENERATED');
    assert.equal(calls.irrigationMission.length, 1);
});

test('two instances: the second insert of the same gadget, type and period is ignored, not an error', async () => {
    const {deps} = makeDeps();
    await orchestrator.processSensorMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    deps.AiSchedules.docs[0].expiryAt = new Date(NOW.getTime() - 1000);     // the first instance's record is not visible yet to the second one
    const second = await orchestrator.processSensorMission(ctxBase(), {trigger: 'NIGHTLY', deps});
    assert.equal(second.action, 'GENERATED');
    assert.equal(deps.AiSchedules.docs.length, 1);
});

test('gadget lock: a second mission on the same gadget at the same time is skipped', async () => {
    let release;
    const first = orchestrator.withGadgetLock('devX', () => new Promise((resolve) => { release = resolve; }));
    const second = await orchestrator.withGadgetLock('devX', async () => 'ran');
    assert.equal(second.reason, 'BUSY');
    release('done');
    assert.equal(await first, 'done');
    assert.equal(await orchestrator.withGadgetLock('devX', async () => 'again'), 'again');
});

test('irrigation: the forecast the model saw is stored in the record, {unavailable: true} when there was none', async () => {
    const forecast = [{date: '2026-12-07', maxTempC: 22, minTempC: 12, rainMm: 0, rainChancePercent: 5, et0Mm: 2.1}];
    const withForecast = makeDeps({getForecast: async () => forecast});
    await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'ADMIN', deps: withForecast.deps});
    assert.deepEqual(withForecast.deps.AiSchedules.docs[0].inputs.weather, forecast);

    const without = makeDeps();                                                 // getForecast returns null
    await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'ADMIN', deps: without.deps});
    assert.deepEqual(without.deps.AiSchedules.docs[0].inputs.weather, {unavailable: true});
});

test('reasoning: stored on the record next to the summary, not inside the plan; a reused record carries none', async () => {
    const llm = makeDeps({
        runIrrigationMission: async () => ({plan: {schedules: [{startTime: '06:00', repeat: 'day', days: [], seconds: 600}], summary: 'short', reasoning: 'step 1 ... step 6'}, source: 'Strong LLM', model: 'm', thoughts: 'native thoughts', warnings: []}),
    });
    await orchestrator.processIrrigationMission(ctxBase(), {trigger: 'ADMIN', deps: llm.deps});
    const record = llm.deps.AiSchedules.docs[0];
    assert.equal(record.reasoning, 'step 1 ... step 6');
    assert.equal(record.modelThoughts, 'native thoughts');
    assert.equal(record.plan.reasoning, undefined);
    assert.equal(record.summary, 'short');

    const sensor = makeDeps({
        runSensorMission: async () => ({plan: {schedules: [{repeat: 'day', time: '06:00'}], summary: 's', reasoning: 'why 06:00'}, source: 'Light LLM', model: 'm', warnings: []}),
    });
    await orchestrator.processSensorMission(ctxBase(), {trigger: 'ADMIN', deps: sensor.deps});
    assert.equal(sensor.deps.AiSchedules.docs[0].reasoning, 'why 06:00');
    assert.equal(sensor.deps.AiSchedules.docs[0].plan.reasoning, undefined);

    const reused = makeDeps({
        findReusableSensorRecord: async () => ({record: {_id: 'r1', plan: {schedules: [{repeat: 'day', time: '06:00'}], summary: 'old', reasoning: 'old reasoning'}}, km: 3}),
    });
    await orchestrator.processSensorMission(ctxBase(), {trigger: 'ADMIN', deps: reused.deps});
    assert.equal(reused.deps.AiSchedules.docs[0].source, 'REUSED');
    assert.equal(reused.deps.AiSchedules.docs[0].reasoning, undefined);
});

test('promptVersion: stored for LLM results, absent for reused ones', async () => {
    const llm = makeDeps({
        runSensorMission: async () => ({plan: {schedules: [{repeat: 'day', time: '06:00'}], summary: 's'}, source: 'Light LLM', model: 'm', promptVersion: 'abc12345', warnings: []}),
    });
    await orchestrator.processSensorMission(ctxBase(), {trigger: 'ADMIN', deps: llm.deps});
    assert.equal(llm.deps.AiSchedules.docs[0].promptVersion, 'abc12345');
});
