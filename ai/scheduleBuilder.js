const {config} = require('./config');
const {addDaysToDateKey, storedEpochSeconds} = require('./timeUtils');

/**
 * Turns a validated plan (human form: time of day, repeat, days, duration) into the {frm, len, msk, to} values
 * stored in Variables. The AI never does epoch or bitmask maths: this is the only place that does.
 *
 * Schedule semantics (as in the app and in updateVariable):
 *  - frm: start (local wall clock of the gadget, stored without the gadget's UTC offset, see timeUtils.js)
 *  - to: end of the repetition, 0 = never ends / does not repeat
 *  - msk: Arduino Cloud schedule mask from createScheduleMask
 */

// createScheduleMask lives in controllers/iotCloud.js, required lazily to avoid a circular require at start-up
const defaultMaskFn = () => require('../controllers/iotCloud').createScheduleMask;

const mask = (maskFn, ...args) => {
    const value = maskFn(...args);
    if (value === -1) throw new Error(`createScheduleMask refused ${JSON.stringify(args)}`);
    return value;
};

// Sensor schedules never end (to = 0) so readings never stop, even if the backend is down for a while
const buildSensorSchedules = (plan, {todayKey, offsetHours, maskFn = defaultMaskFn()}) => {
    return plan.schedules.map((item) => ({
        frm: storedEpochSeconds(todayKey, item.time, offsetHours),
        len: config.sensor.len,
        msk: mask(maskFn, item.repeat),
        to: 0,
    }));
};

/**
 * Irrigation schedules never end either (to = 0): if the AI side fails silently, the last good plan keeps running
 * instead of the farm's irrigation stopping. A new plan replaces them when the next run succeeds.
 *
 * @param startOffsetDays 1 when the soil is saturated: the first run moves to tomorrow (the week is not cancelled)
 */
const buildIrrigationSchedules = (plan, {todayKey, offsetHours, startOffsetDays = 0, maskFn = defaultMaskFn()}) => {
    const anchorKey = addDaysToDateKey(todayKey, startOffsetDays);

    return plan.schedules.map((item) => {
        if (item.repeat === 'once') {
            const date = item.date < anchorKey ? anchorKey : item.date;
            return {
                frm: storedEpochSeconds(date, item.startTime, offsetHours),
                len: item.seconds,
                msk: mask(maskFn, 'does not repeat'),
                to: 0,
            };
        }

        return {
            frm: storedEpochSeconds(anchorKey, item.startTime, offsetHours),
            len: item.seconds,
            msk: item.repeat === 'week'
                ? mask(maskFn, 'week', 1, item.days)
                : mask(maskFn, 'day'),
            to: 0,
        };
    });
};

module.exports = {buildSensorSchedules, buildIrrigationSchedules};
