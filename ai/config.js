/**
 * AI Enablement: every tunable value lives here, read from the environment with a safe default.
 * Nothing in this folder reads process.env directly except this file.
 */

const num = (name, fallback) => {
    const value = Number(process.env[name]);
    return process.env[name] !== undefined && process.env[name] !== '' && Number.isFinite(value) ? value : fallback;
};

const bool = (name, fallback) => {
    const value = process.env[name];
    if (value === undefined || value === '') return fallback;
    return ['true', '1', 'yes', 'on'].includes(String(value).toLowerCase());
};

// Read at call time (not at load time) so the switches can be flipped without a code change
const config = {
    // Kill switch: false stops every job and trigger. Turning AI on/off for a gadget in the app still works.
    get enabled() { return bool('AI_ENABLED', true); },

    // Dry-run: everything runs (LLM, validation, aiSchedules records with status DRY_RUN) but nothing is written to Arduino Cloud
    get dryRun() { return bool('AI_DRY_RUN', false); },

    // The model's own explanation of each result, stored in aiSchedules for review (not used for any decision)
    reasoning: {maxChars: 1500, maxThoughtsChars: 8000},

    groq: {
        get apiKey() { return process.env.GROQ_API_KEY; },
        // Groq retires models from time to time (the llama-3.x ones were deprecated): the ids are settings, not code.
        // Mission 1 starts on the light model; Mission 2 and the Mission 1 fallback use the strong model.
        get lightModel() { return process.env.AI_GROQ_LIGHT_MODEL || 'openai/gpt-oss-20b'; },
        get strongModel() { return process.env.AI_GROQ_STRONG_MODEL || 'openai/gpt-oss-120b'; },
        // gpt-oss models reason before answering; 'low' keeps it fast and leaves the token budget for the JSON
        get reasoningEffort() { return process.env.AI_GROQ_REASONING_EFFORT || 'low'; },
        temperature: 0.1,
        get maxConcurrent() { return num('AI_GROQ_CONCURRENCY', 3); },
        get maxRetries() { return num('AI_GROQ_MAX_RETRIES', 4); },
        get baseBackoffMs() { return num('AI_GROQ_BACKOFF_MS', 2000); },
        get timeoutMs() { return num('AI_GROQ_TIMEOUT_MS', 60000); },
    },

    weather: {
        get apiKey() { return process.env.OPEN_METEO_API_KEY; },   // empty = free non-commercial endpoint, set it when you take a paid plan
        get cacheHours() { return num('AI_WEATHER_CACHE_HOURS', 6); },
        get timeoutMs() { return num('AI_WEATHER_TIMEOUT_MS', 10000); },
    },

    // Nightly job time is in backend-machine time, like the NOTIFY_CHECK_HOUR / NOTIFY_GMT pair of the notification job
    job: {
        get hour() { return num('AI_JOB_HOUR', 1); },
        get gmt() { return num('AI_JOB_GMT', 2); },
        get retryMinute() { return num('AI_RETRY_MINUTE', 30); },
        get gadgetDelayMs() { return num('AI_GADGET_DELAY_MS', 500); },
    },

    // How long a generated record stays valid
    expiryDays: {
        SENSOR: 30,
        IRRIGATION: 7,
    },

    // Irrigation schedules stop this many days after the record expires, so a dead backend cannot irrigate forever.
    // Sensor schedules never end (to = 0): readings must never stop.

    // Minimum data before the AI may run: a soilMoisture reading in each of the last N 24-hour windows
    readiness: {
        windowDays: 3,
        historyDays: 7,
    },

    sensor: {
        len: 10,                                                   // seconds, never returned by the AI
        maxSchedules: 5,
        get maxSamplesPerDay() { return num('AI_MAX_SAMPLES_PER_DAY', 12); },   // battery protection, hourly (24) is refused
    },

    irrigation: {
        maxSchedules: 5,
        maxOnceSlots: 1,                                                           // one-off exceptions only
        get minRunSeconds() { return num('AI_MIN_RUN_SECONDS', 60); },
        get maxRunSeconds() { return num('AI_MAX_RUN_SECONDS', 3600); },           // one run
        get maxDailySeconds() { return num('AI_MAX_DAILY_SECONDS', 7200); },       // all runs of one day
        get maxRunsPerDay() { return num('AI_MAX_RUNS_PER_DAY', 4); },
        get minGapMinutes() { return num('AI_MIN_GAP_MINUTES', 30); },             // between the end of a run and the next start
        get saturationPercent() { return num('AI_SATURATION_PERCENT', 90); },      // soil moisture at or above: no irrigation today
        get maxWeeklyEt0Factor() { return num('AI_MAX_WEEKLY_ET0_FACTOR', 1.5); },  // water of the week (mm over the served area) at most this times the week's forecast et0
        get skipWeekRainMm() { return num('AI_SKIP_WEEK_RAIN_MM', 15); },          // forecast rain of the week at or above: a week without irrigation is acceptable
    },

    // Plausible reading ranges, anything outside is dropped as a sensor fault
    readingRanges: {
        soilN: [0, 5000],
        soilP: [0, 5000],
        soilK: [0, 5000],
        soilPh: [0, 14],
        soilEc: [0, 20000],
        soilTemp: [-20, 80],
        soilMoisture: [0, 100],
        airTemp: [-40, 85],
        airHumidity: [0, 100],
    },

    reuse: {
        get sensorMaxKm() { return num('AI_REUSE_SENSOR_KM', 25); },
        get irrigationMaxKm() { return num('AI_REUSE_IRRIGATION_KM', 10); },
        get irrigationMaxAgeDays() { return num('AI_REUSE_IRRIGATION_AGE_DAYS', 3); },
        get irrigationMaxDistance() { return num('AI_REUSE_IRRIGATION_DISTANCE', 0.4); },   // weighted distance 0 (same) to 1 (different)
        get flowTolerance() { return num('AI_REUSE_FLOW_TOLERANCE', 0.2); },
        minComparableVariables: 5,
    },

    // Weighted tolerance per variable for the Mission 2 similarity score
    similarity: {
        soilMoisture: {weight: 0.35, tolerance: 8},
        airTemp: {weight: 0.15, tolerance: 3},
        airHumidity: {weight: 0.10, tolerance: 10},
        soilTemp: {weight: 0.10, tolerance: 3},
        soilEc: {weight: 0.05, relative: 0.25},     // relative because the sensor's unit (uS/cm or mS/cm) is not fixed here
        soilPh: {weight: 0.05, tolerance: 0.5},
        soilN: {weight: 0.05, relative: 0.2},
        soilP: {weight: 0.05, relative: 0.2},
        soilK: {weight: 0.05, relative: 0.2},
    },

    cropNameMaxLength: 40,
    gpsDecimals: 2,
    stageChangeDebounceMs: 60 * 1000,
};

const SENSOR_VARIABLES = ['soilN', 'soilP', 'soilK', 'soilPh', 'soilEc', 'soilTemp', 'soilMoisture', 'airTemp', 'airHumidity'];

module.exports = {config, SENSOR_VARIABLES};
