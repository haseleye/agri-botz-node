/**
 * Time helpers for a gadget's own time zone (the IANA name stored in its gmtZone variable, e.g. "Africa/Cairo").
 *
 * How schedules travel (see updateVariable in controllers/iotCloud.js):
 *  - the app sends frm/to as the epoch of the wall-clock time the user picked,
 *  - Mongo keeps that value as it is,
 *  - the backend adds the gadget's UTC offset (hours * 3600) before publishing to Arduino Cloud.
 * So the stored value of "06:00 local" is  Date.UTC(06:00 as if UTC) - offset,  and the offset is added back on publish.
 * The AI builder follows exactly the same convention.
 */

const DAY_KEYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Same logic as getTimeZoneOffset in utils/gmtCities.js (hours, may be fractional)
const utcOffsetHours = (timeZone, at = new Date()) => {
    const parts = new Intl.DateTimeFormat('en-US', {timeZone, timeZoneName: 'shortOffset'}).formatToParts(at);
    const offsetPart = parts.find((part) => part.type === 'timeZoneName')?.value;

    if (!offsetPart || offsetPart === 'GMT') return 0;

    const match = offsetPart.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);
    if (!match) throw new Error('Offset parsing error');

    const sign = match[1] === '+' ? 1 : -1;
    return sign * (Number(match[2]) + (match[3] ? Number(match[3]) : 0) / 60);
};

// {year, month, day, weekday(0=Sun), dateKey 'YYYY-MM-DD'} of an instant in a time zone
const localDateParts = (timeZone, at = new Date()) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(at);
    const get = (type) => Number(parts.find((part) => part.type === type).value);
    const year = get('year');
    const month = get('month');
    const day = get('day');
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();

    return {year, month, day, weekday, dateKey: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`};
};

// 'YYYY-MM-DD' + n days -> 'YYYY-MM-DD' (calendar arithmetic, no time zone involved)
const addDaysToDateKey = (dateKey, days) => {
    const [year, month, day] = dateKey.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day + days));
    return date.toISOString().slice(0, 10);
};

const weekdayOfDateKey = (dateKey) => {
    const [year, month, day] = dateKey.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
};

/**
 * The value stored in Mongo for "dateKey at HH:MM in the gadget's time zone"
 * (the wall clock read as UTC, minus the gadget's offset; the offset is added back when it is published).
 */
const storedEpochSeconds = (dateKey, time, offsetHours) => {
    const [year, month, day] = dateKey.split('-').map(Number);
    const [hour, minute] = time.split(':').map(Number);
    const wallClockAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0) / 1000;
    return Math.round(wallClockAsUtc - offsetHours * 3600);
};

const isValidTime = (value) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const isValidDateKey = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));

const minutesOfTime = (time) => {
    const [hour, minute] = time.split(':').map(Number);
    return hour * 60 + minute;
};

module.exports = {
    DAY_KEYS,
    utcOffsetHours,
    localDateParts,
    addDaysToDateKey,
    weekdayOfDateKey,
    storedEpochSeconds,
    isValidTime,
    isValidDateKey,
    minutesOfTime,
};
