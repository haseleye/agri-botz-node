const {config} = require('./config');
const {chatJson} = require('./groqClient');
const {validateSensorPlan, validateIrrigationPlan} = require('./validators');
const crypto = require('crypto');
const prompts = require('./prompts');

// Short fingerprint of the system prompt, stored on each record so a result can be tied to the prompt that produced it
const promptVersion = (system) => crypto.createHash('sha1').update(system).digest('hex').slice(0, 8);

/**
 * The two AI missions. Each one asks the model, passes the answer through the safety validators and returns a clean plan
 * in the human vocabulary (the schedule builder turns it into frm/len/msk/to).
 *
 *  Mission 1 (sensor schedule):  the light model first (AI_GROQ_LIGHT_MODEL); if its answer is invalid, the strong model (AI_GROQ_STRONG_MODEL).
 *  Mission 2 (irrigation):       the strong model; if its answer is invalid, ONE more try on the same model
 *                                with the reasons for the rejection; then the mission fails (the last good schedules stay).
 *
 * `chat` can be replaced in tests.
 */

class MissionError extends Error {
    constructor(message, errors = [], attempts = []) {
        super(message);
        this.name = 'MissionError';
        this.errors = errors;
        this.attempts = attempts;
    }
}

const attemptOnce = async ({chat, model, system, user, validate}) => {
    try {
        const {json, usage, thoughts} = await chat({model, system, user});
        const checked = validate(json);
        return {model, usage, thoughts, ok: checked.ok, plan: checked.plan, errors: checked.errors, warnings: checked.warnings, raw: json};
    }
    catch (err) {
        // Not JSON, or Groq unreachable after the retries: counts as a failed attempt
        return {model, ok: false, plan: null, errors: [err.message], warnings: [], raw: null, failure: err.code || 'ERROR'};
    }
};

const runSensorMission = async (input, {chat = chatJson} = {}) => {
    const system = prompts.SENSOR_SYSTEM_PROMPT;
    const user = prompts.buildSensorUserMessage(input);
    const attempts = [];

    for (const model of [config.groq.lightModel, config.groq.strongModel]) {
        const attempt = await attemptOnce({chat, model, system, user, validate: validateSensorPlan});
        attempts.push(attempt);
        if (attempt.ok) {
            return {
                plan: attempt.plan,
                source: model === config.groq.lightModel ? 'Light LLM' : 'Strong LLM',
                model,
                warnings: attempt.warnings,
                thoughts: attempt.thoughts,
                promptVersion: promptVersion(system),
                attempts,
            };
        }
    }

    throw new MissionError('Sensor mission failed on both models', attempts[attempts.length - 1].errors, attempts);
};

const runIrrigationMission = async (input, {chat = chatJson} = {}) => {
    const system = prompts.IRRIGATION_SYSTEM_PROMPT;
    const baseUser = prompts.buildIrrigationUserMessage(input);
    const forecastRainMm = Array.isArray(input.weather) ? input.weather.reduce((sum, day) => sum + (Number.isFinite(day && day.rainMm) ? day.rainMm : 0), 0) : undefined;
    const forecastEt0Mm = Array.isArray(input.weather) ? input.weather.reduce((sum, day) => sum + (Number.isFinite(day && day.et0Mm) ? day.et0Mm : 0), 0) : undefined;
    const irrigation = input.irrigation || {};
    const litersPerMinute = irrigation.literPerHourRate > 0 && irrigation.count > 0 ? irrigation.literPerHourRate / 60 * irrigation.count : undefined;
    const servedAreaM2 = irrigation.coverage ? irrigation.coverage.servedAreaM2 : undefined;
    const validate = (json) => validateIrrigationPlan(json, {todayKey: input.todayKey, latestMoisture: input.latestMoisture, forecastRainMm, forecastEt0Mm, litersPerMinute, servedAreaM2});
    const model = config.groq.strongModel;
    const attempts = [];

    let user = baseUser;
    for (let round = 0; round < 2; round++) {
        const attempt = await attemptOnce({chat, model, system, user, validate});
        attempts.push(attempt);
        if (attempt.ok) {
            return {plan: attempt.plan, source: 'Strong LLM', model, warnings: attempt.warnings, thoughts: attempt.thoughts, promptVersion: promptVersion(system), attempts};
        }
        // The Groq call itself failed (after its own retries): a second try now would hit the same wall, the hourly retry will do it
        if (attempt.failure === 'GROQ_FAILED') break;
        user = `${baseUser}\n\n${prompts.buildRetryNote(attempt.errors)}`;
    }

    throw new MissionError('Irrigation mission failed', attempts[attempts.length - 1].errors, attempts);
};

module.exports = {runSensorMission, runIrrigationMission, MissionError};
