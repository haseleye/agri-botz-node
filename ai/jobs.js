const schedule = require('node-schedule');
const {config} = require('./config');
const {runCycle} = require('./triggers');

/**
 * Two jobs, both skipped while the kill switch (AI_ENABLED=false) is on:
 *   - nightly, once a day off-peak for the backend machine (AI_JOB_HOUR in the time zone AI_JOB_GMT, the same pair of values
 *     as NOTIFY_CHECK_HOUR / NOTIFY_GMT of the notification job)
 *   - hourly at minute AI_RETRY_MINUTE, which retries whatever failed (a gadget is processed only when it is due)
 */
const startAiJobs = () => {
    const nightly = new schedule.RecurrenceRule();
    const hour = config.job.hour - config.job.gmt;
    nightly.hour = hour < 0 ? hour + 24 : hour % 24;
    nightly.minute = 0;
    nightly.tz = 'Etc/UTC';
    schedule.scheduleJob('ai-nightly', nightly, () => runCycle('NIGHTLY').catch((err) => console.log('[AI] nightly job failed:', err.message)));

    const hourly = new schedule.RecurrenceRule();
    hourly.minute = config.job.retryMinute;
    hourly.tz = 'Etc/UTC';
    schedule.scheduleJob('ai-retry', hourly, () => runCycle('RETRY').catch((err) => console.log('[AI] retry job failed:', err.message)));

    console.log(`[AI] jobs scheduled: nightly at ${String(nightly.hour).padStart(2, '0')}:00 UTC, retry every hour at minute ${config.job.retryMinute}`);
};

module.exports = {startAiJobs};
