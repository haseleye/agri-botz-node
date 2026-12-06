const {config} = require('./config');

/**
 * Groq chat completions in JSON mode at temperature 0.1.
 *  - A small concurrency limit, so the nightly job cannot flood Groq.
 *  - 429 (rate limit) and 5xx are retried with backoff, honouring the retry-after header Groq sends.
 *  - Anything else (bad request, bad key) is not retried.
 * `createClient` can be replaced in tests.
 */

class Semaphore {
    constructor(getLimit) {
        this.getLimit = getLimit;
        this.active = 0;
        this.queue = [];
    }

    async run(task) {
        if (this.active >= this.getLimit()) {
            await new Promise((resolve) => this.queue.push(resolve));
        }
        this.active += 1;
        try {
            return await task();
        }
        finally {
            this.active -= 1;
            const next = this.queue.shift();
            if (next) next();
        }
    }
}

const semaphore = new Semaphore(() => Math.max(1, config.groq.maxConcurrent));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let sharedClient = null;
const defaultCreateClient = () => {
    if (!sharedClient) {
        const Groq = require('groq-sdk');
        sharedClient = new Groq({apiKey: config.groq.apiKey, maxRetries: 0, timeout: config.groq.timeoutMs});   // retries are ours
    }
    return sharedClient;
};

const isRetryable = (err) => {
    const status = err && (err.status || err.statusCode);
    return status === 429 || (status >= 500 && status <= 599) || (!status && /timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND/i.test(String(err && (err.code || err.message))));
};

// Seconds from retry-after (plain or Headers object), if Groq sent it
const retryAfterMs = (err) => {
    const headers = err && err.headers;
    const raw = headers && (typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after']);
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
};

/**
 * @returns {{json: object, model: string, usage: object|undefined}}
 * @throws Error with `.code` = 'GROQ_JSON' (answer was not JSON), 'GROQ_FAILED' (retries exhausted or not retryable)
 */
const chatJson = async ({model, system, user, maxTokens = 4000}, {createClient = defaultCreateClient, sleepFn = sleep} = {}) => {
    return semaphore.run(async () => {
        const client = createClient();
        let attempt = 0;

        for (;;) {
            try {
                const completion = await client.chat.completions.create({
                    model,
                    temperature: config.groq.temperature,
                    response_format: {type: 'json_object'},
                    max_completion_tokens: maxTokens,
                    ...(String(model).startsWith('openai/gpt-oss') ? {reasoning_effort: config.groq.reasoningEffort} : {}),
                    messages: [
                        {role: 'system', content: system},
                        {role: 'user', content: user},
                    ],
                });

                const text = completion.choices && completion.choices[0] && completion.choices[0].message && completion.choices[0].message.content;
                let json;
                try {
                    json = JSON.parse(text);
                }
                catch (parseError) {
                    const error = new Error('Groq answer is not valid JSON');
                    error.code = 'GROQ_JSON';
                    throw error;
                }
                // gpt-oss models return their own chain of thought next to the answer: kept for review only
                const message = completion.choices[0].message;
                const thoughts = typeof message.reasoning === 'string' ? message.reasoning.trim().slice(0, config.reasoning.maxThoughtsChars) : '';
                return {json, model, usage: completion.usage, thoughts};
            }
            catch (err) {
                if (err.code === 'GROQ_JSON') throw err;

                if (!isRetryable(err) || attempt >= config.groq.maxRetries) {
                    const error = new Error(`Groq request failed: ${err.message}`);
                    error.code = 'GROQ_FAILED';
                    error.status = err.status;
                    throw error;
                }

                const backoff = retryAfterMs(err) ?? config.groq.baseBackoffMs * 2 ** attempt;
                attempt += 1;
                await sleepFn(Math.min(backoff, 60000));
            }
        }
    });
};

module.exports = {chatJson, isRetryable, retryAfterMs, Semaphore};
