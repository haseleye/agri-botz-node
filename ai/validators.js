const {config, SENSOR_VARIABLES} = require('./config');
const {DAY_KEYS, isValidTime, isValidDateKey, minutesOfTime, addDaysToDateKey, weekdayOfDateKey} = require('./timeUtils');

/**
 * The safety layer. The AI is advisory: nothing it returns reaches a variable before it passes through here,
 * whatever the model, the location or the crop. Every function returns {ok, errors, warnings, plan}
 * where `plan` is the cleaned plan (normalised values, duplicates removed) that the schedule builder uses.
 */

const dayKeyOf = (value) => {
    const text = String(value).trim().toLowerCase().slice(0, 3);
    return DAY_KEYS.find((day) => day.toLowerCase() === text) || null;
};

const result = (errors, warnings, plan) => ({ok: errors.length === 0, errors, warnings, plan});

// ---------- Mission 1: sensor schedules ----------

const validateSensorPlan = (plan) => {
    const errors = [];
    const warnings = [];

    if (!plan || !Array.isArray(plan.schedules) || plan.schedules.length === 0) {
        return result(['schedules must be a non-empty array'], warnings, null);
    }
    if (plan.schedules.length > config.sensor.maxSchedules) {
        errors.push(`at most ${config.sensor.maxSchedules} schedules are allowed`);
    }

    const cleaned = [];
    const seen = new Set();
    let samplesPerDay = 0;

    plan.schedules.slice(0, config.sensor.maxSchedules).forEach((item, index) => {
        const label = `schedules[${index}]`;
        const repeat = item && String(item.repeat || 'day').toLowerCase();

        if (!item || !['day', 'hour'].includes(repeat)) {
            errors.push(`${label}.repeat must be "day" or "hour"`);
            return;
        }

        const time = item.time === undefined ? '00:00' : item.time;
        if (!isValidTime(time)) {
            errors.push(`${label}.time must be HH:MM (24-hour)`);
            return;
        }

        const key = `${repeat}@${time}`;
        if (seen.has(key)) {
            warnings.push(`${label} duplicates another schedule and was dropped`);
            return;
        }
        seen.add(key);

        samplesPerDay += repeat === 'hour' ? 24 : 1;
        cleaned.push({repeat, time});
    });

    if (errors.length === 0 && cleaned.length === 0) errors.push('no usable schedule');
    if (samplesPerDay > config.sensor.maxSamplesPerDay) {
        errors.push(`${samplesPerDay} samples per day exceeds the limit of ${config.sensor.maxSamplesPerDay} (battery)`);
    }

    cleaned.sort((a, b) => minutesOfTime(a.time) - minutesOfTime(b.time));
    return result(errors, warnings, errors.length ? null : {schedules: cleaned, summary: cleanSummary(plan.summary), reasoning: cleanReasoning(plan.reasoning)});
};

// ---------- Mission 2: irrigation schedules ----------

// The placeholder the controller needs when no day of the week gets water: one "once" slot of the minimum run
const isNoIrrigationPlan = (schedules) => schedules.length === 1 && schedules[0].repeat === 'once' && schedules[0].seconds === config.irrigation.minRunSeconds;

/**
 * @param context.latestMoisture latest soil moisture reading (percent), when known
 * @param context.forecastRainMm total forecast rain of the plan week (mm), when known
 * @param context.forecastEt0Mm total forecast et0 of the plan week (mm), when known
 * @param context.litersPerMinute water the emitters deliver per minute, and context.servedAreaM2 the area they serve, when known
 */
const validateIrrigationPlan = (plan, {todayKey, latestMoisture, forecastRainMm, forecastEt0Mm, litersPerMinute, servedAreaM2}) => {
    const errors = [];
    const warnings = [];
    const limits = config.irrigation;

    if (!plan || !Array.isArray(plan.schedules) || plan.schedules.length === 0) {
        return result(['schedules must be a non-empty array'], warnings, null);
    }
    if (plan.schedules.length > limits.maxSchedules) {
        errors.push(`at most ${limits.maxSchedules} schedules are allowed`);
    }

    const cleaned = [];

    plan.schedules.slice(0, limits.maxSchedules).forEach((item, index) => {
        const label = `schedules[${index}]`;
        if (!item || typeof item !== 'object') {
            errors.push(`${label} must be an object`);
            return;
        }

        const repeat = String(item.repeat || '').toLowerCase();
        if (!['day', 'week', 'once'].includes(repeat)) {
            errors.push(`${label}.repeat must be "day", "week" or "once"`);
            return;
        }
        if (!isValidTime(item.startTime)) {
            errors.push(`${label}.startTime must be HH:MM (24-hour)`);
            return;
        }

        const minutes = Number(item.durationMinutes);
        if (!Number.isFinite(minutes)) {
            errors.push(`${label}.durationMinutes must be a number`);
            return;
        }
        const seconds = Math.round(minutes * 60);
        if (seconds < limits.minRunSeconds || seconds > limits.maxRunSeconds) {
            errors.push(`${label}.durationMinutes must be between ${limits.minRunSeconds / 60} and ${limits.maxRunSeconds / 60}`);
            return;
        }
        if (minutesOfTime(item.startTime) + seconds / 60 > 24 * 60) {
            errors.push(`${label} must finish before midnight`);
            return;
        }

        const entry = {repeat, startTime: item.startTime, seconds};

        if (repeat === 'week') {
            const days = Array.isArray(item.days) ? [...new Set(item.days.map(dayKeyOf))] : [];
            if (days.length === 0 || days.includes(null)) {
                errors.push(`${label}.days must list weekdays (Sun, Mon, Tue, Wed, Thu, Fri, Sat)`);
                return;
            }
            entry.days = DAY_KEYS.filter((day) => days.includes(day));
        }
        else if (repeat === 'day') {
            entry.days = [...DAY_KEYS];
        }
        else {
            const date = item.date === undefined ? todayKey : item.date;
            if (!isValidDateKey(date) || date < todayKey || date > addDaysToDateKey(todayKey, 7)) {
                errors.push(`${label}.date must be YYYY-MM-DD within the next 7 days`);
                return;
            }
            entry.date = date;
            entry.days = [DAY_KEYS[weekdayOfDateKey(date)]];
        }

        cleaned.push(entry);
    });

    // A "once" slot runs a single time and is gone afterwards, so it is only allowed as one genuine exception
    const onceCount = cleaned.filter((entry) => entry.repeat === 'once').length;
    if (onceCount > limits.maxOnceSlots) {
        errors.push(`at most ${limits.maxOnceSlots} "once" slot is allowed, and only for a genuine one-off exception; put every ordinary weekday in a "day" or "week" slot (group weekdays with similar durations into one "week" slot, using the longest duration if needed)`);
    }

    // A whole week without irrigation needs a reason in the data: very wet soil or enough forecast rain
    if (errors.length === 0 && isNoIrrigationPlan(cleaned) && Number.isFinite(latestMoisture)) {
        const wet = latestMoisture >= limits.saturationPercent;
        const rainy = Number.isFinite(forecastRainMm) && forecastRainMm >= limits.skipWeekRainMm;
        if (!wet && !rainy) {
            errors.push(`a week without irrigation is only allowed when the soil moisture is at least ${limits.saturationPercent} percent or the forecast rain of the week is at least ${limits.skipWeekRainMm} mm; now the soil moisture is ${latestMoisture} percent and the forecast rain is ${Number.isFinite(forecastRainMm) ? Math.round(forecastRainMm * 10) / 10 : 'unknown'} mm. Plan real irrigation runs with the water need method, and leave out only the days that have a reason in the data`);
        }
    }

    // Plausibility of the weekly amount: a plan cannot apply far more water than the crop can use (a sum or unit slip in the model's arithmetic)
    if (errors.length === 0 && !isNoIrrigationPlan(cleaned) && forecastEt0Mm > 0 && litersPerMinute > 0 && servedAreaM2 > 0) {
        const weeklySeconds = cleaned.reduce((sum, entry) => sum + entry.seconds * entry.days.length, 0);
        const appliedMm = (weeklySeconds / 60) * litersPerMinute / servedAreaM2;
        const allowedMm = limits.maxWeeklyEt0Factor * forecastEt0Mm;
        if (appliedMm > allowedMm) {
            errors.push(`the plan applies about ${Math.round(appliedMm * 10) / 10} mm of water over ${Math.round(weeklySeconds / 60)} minutes of running in the week, but the forecast et0 of the week is only ${Math.round(forecastEt0Mm * 10) / 10} mm and at most ${limits.maxWeeklyEt0Factor} times that (${Math.round(allowedMm * 10) / 10} mm, about ${Math.floor(allowedMm * servedAreaM2 / litersPerMinute)} minutes of running) is allowed. Recompute each day as et0 x Kc in mm (1 mm = ${servedAreaM2} litres over the served area), then litres divided by ${Math.round(litersPerMinute * 1000) / 1000} litres per minute`);
        }
    }

    if (errors.length === 0) checkDailyLimits(cleaned, errors);

    return result(errors, warnings, errors.length ? null : {schedules: cleaned, summary: cleanSummary(plan.summary), reasoning: cleanReasoning(plan.reasoning)});
};

// Per weekday: number of runs, total seconds, no overlap, minimum gap between runs
const checkDailyLimits = (schedules, errors) => {
    const limits = config.irrigation;

    DAY_KEYS.forEach((day) => {
        const runs = schedules
            .filter((entry) => entry.days.includes(day))
            .map((entry) => ({start: minutesOfTime(entry.startTime), end: minutesOfTime(entry.startTime) + entry.seconds / 60}))
            .sort((a, b) => a.start - b.start);

        if (runs.length > limits.maxRunsPerDay) {
            errors.push(`${day}: ${runs.length} runs exceeds the limit of ${limits.maxRunsPerDay} per day`);
        }

        const total = runs.reduce((sum, run) => sum + (run.end - run.start) * 60, 0);
        if (total > limits.maxDailySeconds) {
            errors.push(`${day}: ${Math.round(total / 60)} minutes exceeds the daily limit of ${limits.maxDailySeconds / 60}`);
        }

        for (let i = 1; i < runs.length; i++) {
            if (runs[i].start < runs[i - 1].end) {
                errors.push(`${day}: two runs overlap`);
            }
            else if (runs[i].start - runs[i - 1].end < limits.minGapMinutes) {
                errors.push(`${day}: runs must be at least ${limits.minGapMinutes} minutes apart`);
            }
        }
    });
};

// ---------- built schedules ({frm, len, msk, to}) ----------

const validateBuiltSchedules = (values, kind) => {
    const errors = [];
    const maxCount = kind === 'SENSOR' ? config.sensor.maxSchedules : config.irrigation.maxSchedules;

    if (!Array.isArray(values) || values.length < 1 || values.length > maxCount) {
        return result([`between 1 and ${maxCount} schedules are required`], [], null);
    }

    values.forEach((value, index) => {
        const label = `values[${index}]`;
        const numbers = ['frm', 'len', 'msk', 'to'].every((field) => Number.isFinite(value[field]) && value[field] >= 0);
        if (!numbers) {
            errors.push(`${label} needs numeric frm, len, msk and to`);
            return;
        }
        if (kind === 'SENSOR' && value.len !== config.sensor.len) {
            errors.push(`${label}.len must be ${config.sensor.len}`);
        }
        if (kind === 'IRRIGATION' && (value.len < config.irrigation.minRunSeconds || value.len > config.irrigation.maxRunSeconds)) {
            errors.push(`${label}.len is outside the allowed run time`);
        }
        if (value.to !== 0 && value.to <= value.frm) {
            errors.push(`${label}.to must be after frm`);
        }
    });

    return result(errors, [], errors.length ? null : values);
};

// ---------- readings ----------

// Drops readings that are not numbers or fall outside the plausible range of their sensor
const sanitizeReadings = (readingsByVariable) => {
    const clean = {};
    const dropped = {};

    SENSOR_VARIABLES.forEach((name) => {
        const [low, high] = config.readingRanges[name];
        const list = Array.isArray(readingsByVariable[name]) ? readingsByVariable[name] : [];
        clean[name] = [];
        dropped[name] = 0;

        list.forEach((reading) => {
            const value = Number(reading.value);
            if (reading.value === null || reading.value === '' || !Number.isFinite(value) || value < low || value > high
                || !(reading.capturedAt instanceof Date) || Number.isNaN(reading.capturedAt.getTime())) {
                dropped[name] += 1;
            }
            else {
                clean[name].push({value, capturedAt: reading.capturedAt});
            }
        });
    });

    return {clean, dropped};
};

// Saturated soil: how many days the irrigation must wait. Runs are shifted later, never cancelled for the whole week.
const saturationShiftDays = (latestMoisture) => {
    if (Number.isFinite(latestMoisture) && latestMoisture >= config.irrigation.saturationPercent) return 1;
    return 0;
};

const cleanReasoning = (value) => typeof value === 'string' ? value.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, config.reasoning.maxChars) : '';

const cleanSummary = (value) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 300) : '';

module.exports = {
    validateSensorPlan,
    validateIrrigationPlan,
    validateBuiltSchedules,
    sanitizeReadings,
    saturationShiftDays,
    dayKeyOf,
};
