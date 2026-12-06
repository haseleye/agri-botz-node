const {config} = require('./config');

/**
 * Writes the 5 schedule variables of a gadget (sensorScheduler1..5 or solenoid1Scheduler1..5): Arduino Cloud first, then Mongo,
 * exactly what updateVariable does for a schedule, but without an HTTP request or a logged-in user.
 *
 *  - All 5 slots are written: the schedules the AI returned, the unused slots set to null (cleared).
 *  - Slots whose value did not change are skipped, so a re-applied plan costs no Arduino Cloud calls.
 *  - Calls are spaced (AI_WRITE_DELAY_MS) so a night's batch does not hammer the Arduino Cloud API.
 *  - Partial failure: if a slot fails, the slots already written are put back to their previous value (best effort) and the
 *    result says ok:false, so the caller keeps the record unapplied and the hourly retry runs again.
 *
 * `deps` can be replaced in tests.
 */

const SLOT_COUNT = 5;
const PREFIX = {SENSOR: 'sensorScheduler', IRRIGATION: 'solenoid1Scheduler'};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const defaultDeps = () => {
    const Variables = require('../models/variables');
    const {connectClient} = require('../controllers/iotCloud');
    const {getTimeZoneOffset} = require('../utils/gmtCities');
    return {
        Variables,
        getTimeZoneOffset,
        publish: async (thingId, variableId, value) => {
            const cloudApi = await connectClient();
            await cloudApi.propertiesV2Publish(thingId, variableId, {value});
        },
        sleep,
        delayMs: Number(process.env.AI_WRITE_DELAY_MS || 300),
    };
};

const sameSchedule = (a, b) => {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.frm === b.frm && a.len === b.len && a.msk === b.msk && a.to === b.to;
};

// What Arduino Cloud receives: null becomes zeros, frm/to get the gadget's UTC offset (the same as updateVariable)
const toCloudValue = (schedule, offsetHours) => {
    if (!schedule) return {frm: 0, len: 0, to: 0, msk: 0};
    return {
        frm: schedule.frm + offsetHours * 3600,
        len: schedule.len,
        to: schedule.to !== 0 ? schedule.to + offsetHours * 3600 : 0,
        msk: schedule.msk,
    };
};

const normalize = (schedule) => schedule ? {frm: schedule.frm, len: schedule.len, msk: schedule.msk, to: schedule.to} : null;

/**
 * @param kind 'SENSOR' | 'IRRIGATION'
 * @param values array of 1..5 {frm, len, msk, to} (stored form, without the UTC offset)
 * @returns {{ok: boolean, changed: number, error?: string, failedSlot?: number, rolledBack?: boolean}}
 */
const writeSchedules = async ({deviceId, kind, values, dryRun = config.dryRun}, deps = defaultDeps()) => {
    const {Variables, getTimeZoneOffset, publish} = deps;
    const names = Array.from({length: SLOT_COUNT}, (_, i) => `${PREFIX[kind]}${i + 1}`);

    const variables = await Variables.find({deviceId, name: {$in: [...names, 'gmtZone']}}).lean();
    const byName = new Map(variables.map((variable) => [variable.name, variable]));

    const missing = names.filter((name) => !byName.has(name));
    if (missing.length || !byName.has('gmtZone')) {
        return {ok: false, changed: 0, error: `missing variables: ${[...missing, ...(byName.has('gmtZone') ? [] : ['gmtZone'])].join(', ')}`};
    }

    const offsetHours = getTimeZoneOffset(byName.get('gmtZone').value);
    const targets = names.map((name, i) => ({name, variable: byName.get(name), target: normalize(values[i] || null), previous: normalize(byName.get(name).value || null)}));
    const changes = targets.filter((slot) => !sameSchedule(slot.target, slot.previous));

    if (dryRun) return {ok: true, changed: changes.length, dryRun: true};

    const written = [];
    for (const slot of changes) {
        try {
            if (written.length) await deps.sleep(deps.delayMs);
            await publish(slot.variable.thingId, slot.variable._id, toCloudValue(slot.target, offsetHours));
            await Variables.updateOne({_id: slot.variable._id}, {value: slot.target, updatedAt: new Date()});
            written.push(slot);
        }
        catch (err) {
            const rolledBack = await rollback(written, offsetHours, deps);
            return {ok: false, changed: written.length, failedSlot: slot.name, error: err.message, rolledBack};
        }
    }

    return {ok: true, changed: written.length};
};

const rollback = async (written, offsetHours, deps) => {
    let allRestored = true;
    for (const slot of written.reverse()) {
        try {
            await deps.publish(slot.variable.thingId, slot.variable._id, toCloudValue(slot.previous, offsetHours));
            await deps.Variables.updateOne({_id: slot.variable._id}, {value: slot.previous, updatedAt: new Date()});
        }
        catch (err) {
            allRestored = false;
            console.log(`AI writer: could not restore ${slot.name}:`, err.message);
        }
    }
    return allRestored;
};

module.exports = {writeSchedules, toCloudValue, sameSchedule};
