const test = require('node:test');
const assert = require('node:assert/strict');
const {createScheduleMask} = require('./helpers');

const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === '../controllers/iotCloud') return {createScheduleMask};
    return originalLoad.apply(this, arguments);
};

process.env.AI_GADGET_DELAY_MS = '0';
const triggers = require('../ai/triggers');

const NOW = new Date('2026-12-06T10:00:00Z');
const gadget = (id, deviceId) => ({id, deviceId, gps: {lat: 30.04, long: 31.24},
    crop: {name: 'tomato', growthStage: 4, soilType: 2},
    irrigation: {emitter: {emitterType: 2, count: 10, literPerHourRate: 30}, pipeSizeInInch: 0.5}});

const users = [
    {_id: 'u1', sites: [
        {id: 's1', isActive: true, isTerminated: false, gadgets: [gadget('g1', 'dev1'), gadget('g2', 'dev2-ai-off')]},
        {id: 's2', isActive: true, isTerminated: true, gadgets: [gadget('g3', 'dev3')]},       // terminated site
        {id: 's3', isActive: false, isTerminated: false, gadgets: [gadget('g4', 'dev4')]},     // inactive site
    ]},
    {_id: 'u2', sites: [{id: 's4', isActive: true, isTerminated: false, gadgets: [gadget('g5', 'dev5')]}]},
];

const variables = [
    {deviceId: 'dev1', name: 'isAiEnabled', value: true}, {deviceId: 'dev1', name: 'gmtZone', value: 'Africa/Cairo'},
    {deviceId: 'dev3', name: 'isAiEnabled', value: true}, {deviceId: 'dev3', name: 'gmtZone', value: 'Africa/Cairo'},
    {deviceId: 'dev4', name: 'isAiEnabled', value: true}, {deviceId: 'dev4', name: 'gmtZone', value: 'Africa/Cairo'},
    {deviceId: 'dev5', name: 'isAiEnabled', value: true}, {deviceId: 'dev5', name: 'gmtZone', value: 'Africa/Cairo'},
];

const fakeDeps = () => {
    const calls = {sensor: [], writes: []};
    const records = [];
    return {calls, deps: {
        Variables: {find: (query) => ({lean: async () => variables.filter((v) =>
            (query.name === 'isAiEnabled' ? v.name === 'isAiEnabled' && v.value === true : query.name.$in.includes(v.name) && v.deviceId === query.deviceId))})},
        Users: {find: () => ({lean: () => ({cursor: () => (async function* () { yield* users; })()})})},
        AiSchedules: {
            findOne: (q) => { const hit = records.filter((r) => r.deviceId === q.deviceId && r.scheduleType === q.scheduleType && (!q.expiryAt || r.expiryAt > q.expiryAt.$gt)); const c = {sort: () => c, lean: async () => hit[0] || null}; return c; },
            create: async (doc) => { records.push(doc); return doc; },
        },
        now: () => NOW,
        findReusableSensorRecord: async () => null,
        findReusableIrrigationRecord: async () => null,
        runSensorMission: async (input) => { calls.sensor.push(input); return {plan: {schedules: [{repeat: 'day', time: '06:00'}], summary: ''}, source: 'Light LLM', model: 'm', warnings: []}; },
        runIrrigationMission: async () => ({plan: {schedules: [{startTime: '06:00', repeat: 'day', days: ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'], seconds: 600}], summary: ''}, source: 'Strong LLM', model: 'm', warnings: []}),
        writeSchedules: async (args) => { calls.writes.push(args); return {ok: true, changed: 1}; },
        loadReadings: async () => {
            const mk = (h) => ({value: 40, capturedAt: new Date(NOW.getTime() - h * 3600 * 1000)});
            return {clean: {soilMoisture: [mk(60), mk(36), mk(12)]}, dropped: {}};
        },
        getForecast: async () => null,
    }};
};

test('cycle: only AI-enabled gadgets of active, non-terminated sites are processed', async () => {
    const {deps, calls} = fakeDeps();
    const result = await triggers.runCycle('NIGHTLY', deps);
    assert.equal(result.gadgets, 2);                                           // dev1 and dev5
    assert.deepEqual(calls.sensor.map((c) => c.timeZone), ['Africa/Cairo', 'Africa/Cairo']);
    assert.equal(calls.writes.filter((w) => w.kind === 'SENSOR').length, 2);
    assert.equal(calls.writes.filter((w) => w.kind === 'IRRIGATION').length, 2);
    assert.equal(result.counts['sensor:GENERATED'], 2);
});

test('cycle: the hourly retry finds nothing due after a successful night', async () => {
    const {deps, calls} = fakeDeps();
    await triggers.runCycle('NIGHTLY', deps);
    const writesAfterNight = calls.writes.length;
    const retry = await triggers.runCycle('RETRY', deps);
    assert.equal(calls.writes.length, writesAfterNight);
    assert.equal(retry.counts['sensor:SKIPPED(NOT_DUE)'], 2);
});

test('cycle: the kill switch stops it, dry run writes nothing', async () => {
    process.env.AI_ENABLED = 'false';
    assert.deepEqual(await triggers.runCycle('NIGHTLY', fakeDeps().deps), {skipped: 'KILL_SWITCH'});
    delete process.env.AI_ENABLED;

    process.env.AI_DRY_RUN = 'true';
    const {deps, calls} = fakeDeps();
    await triggers.runCycle('NIGHTLY', deps);
    assert.ok(calls.writes.length > 0 && calls.writes.every((w) => w.dryRun === true));
    delete process.env.AI_DRY_RUN;
});

test('readiness gate for enabling AI', async () => {
    const {deps} = fakeDeps();
    assert.equal((await triggers.checkAiReadiness('dev1', deps)).ok, true);
    const none = await triggers.checkAiReadiness('dev1', {...deps, loadReadings: async () => ({clean: {}, dropped: {}})});
    assert.equal(none.ok, false);
    assert.match(none.reason, /soilMoisture/);
});

test('crop change: only a real change schedules a run, edits in a row become one', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    process.env.AI_ENABLED = 'true';
    const orchestrator = require('../ai/orchestrator');
    const loaded = [];
    t.mock.method(orchestrator, 'loadGadgetContext', async (by) => { loaded.push(by); return null; });

    triggers.onCropChanged({gadgetId: 'gA', before: {name: 'tomato', growthStage: 4, soilType: 2}, after: {name: 'Tomatoes', growthStage: 4, soilType: 2}});   // same crop after normalising
    t.mock.timers.tick(120000);
    assert.equal(loaded.length, 0);

    triggers.onCropChanged({gadgetId: 'gA', before: {name: 'tomato', growthStage: 4, soilType: 2}, after: {name: 'tomato', growthStage: 5, soilType: 2}});
    t.mock.timers.tick(30000);
    triggers.onCropChanged({gadgetId: 'gA', before: {name: 'tomato', growthStage: 5, soilType: 2}, after: {name: 'tomato', growthStage: 6, soilType: 2}});
    t.mock.timers.tick(59000);
    assert.equal(loaded.length, 0);                                            // still waiting
    t.mock.timers.tick(2000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(loaded, [{gadgetId: 'gA'}]);                              // one run for both edits
    delete process.env.AI_ENABLED;
});

test('irrigation change: a real change runs Mission 2 once, together with a crop edit', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    process.env.AI_ENABLED = 'true';
    const orchestrator = require('../ai/orchestrator');
    const loaded = [];
    t.mock.method(orchestrator, 'loadGadgetContext', async (by) => { loaded.push(by); return null; });

    const before = {emitter: {emitterType: 1, count: 10, literPerHourRate: 2}, pipeSizeInInch: 1};
    triggers.onIrrigationChanged({gadgetId: 'gB', before, after: {...before}});                       // nothing changed
    t.mock.timers.tick(120000);
    assert.equal(loaded.length, 0);

    triggers.onIrrigationChanged({gadgetId: 'gB', before, after: {emitter: {...before.emitter, count: 12}, pipeSizeInInch: 1}});
    t.mock.timers.tick(30000);
    triggers.onCropChanged({gadgetId: 'gB', before: {name: 'tomato', growthStage: 4, soilType: 2}, after: {name: 'tomato', growthStage: 5, soilType: 2}});
    t.mock.timers.tick(61000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(loaded, [{gadgetId: 'gB'}]);                                                    // one run for both edits
    delete process.env.AI_ENABLED;
});
