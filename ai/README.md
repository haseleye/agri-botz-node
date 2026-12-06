# AI Enablement (backend)

Advisory scheduling with GroqCloud. The LLM never controls hardware: it returns a plan in a small human vocabulary,
the safety layer validates it, the schedule builder creates `frm/len/msk/to`, and only then the 5 schedule variables are written.

## Flow

| Event | What runs |
| --- | --- |
| `isAiEnabled` set to true in the app | `updateVariable` first checks the gate (soilMoisture reading in each of the last 3 days), then Mission 1 runs in the background |
| Nightly job (`AI_JOB_HOUR` in `AI_JOB_GMT`) | every AI-enabled gadget (user not suspended, site active and not terminated): Mission 1 if due, Mission 2 if due and ready |
| Hourly job (minute `AI_RETRY_MINUTE`) | the same scan: only gadgets still due, i.e. whatever failed |
| Crop name / growth stage / soil type saved | Mission 2 for that gadget (debounced 60 s), only if AI is enabled |
| `POST /api/iotCloud/ai-run` (admin) | missions for one gadget now |

"Due" = no unexpired record of that type (30 days for SENSOR, 7 days for IRRIGATION). Order for every mission:
own record, then a nearby reusable record (no LLM), then the LLM.

## Environment variables (all optional)

| Variable | Default | Meaning |
| --- | --- | --- |
| `GROQ_API_KEY` | | required |
| `AI_GROQ_LIGHT_MODEL` | openai/gpt-oss-20b | Mission 1 first try (Groq retired llama-3.1-8b-instant) |
| `AI_GROQ_STRONG_MODEL` | openai/gpt-oss-120b | Mission 2 and the Mission 1 fallback (Groq retired llama-3.3-70b-versatile) |
| `AI_GROQ_REASONING_EFFORT` | low | low / medium / high, sent only to gpt-oss models |
| `AI_ENABLED` | true | kill switch: false stops the jobs and every trigger |
| `AI_DRY_RUN` | false | everything runs, nothing is written to Arduino Cloud, records are saved as DRY_RUN |
| `AI_JOB_HOUR`, `AI_JOB_GMT` | 1, 2 | nightly run at 01:00 in GMT+2 (the same pair as `NOTIFY_CHECK_HOUR` / `NOTIFY_GMT`) |
| `AI_RETRY_MINUTE` | 30 | minute of the hourly retry |
| `OPEN_METEO_API_KEY` | empty | empty = free non-commercial endpoint; set it when you move to a paid plan |
| `AI_GROQ_CONCURRENCY` | 3 | simultaneous Groq calls |
| `AI_MAX_SAMPLES_PER_DAY` | 12 | sensor wake-ups per day (battery), hourly is refused |
| `AI_MAX_RUN_SECONDS` / `AI_MAX_DAILY_SECONDS` / `AI_MAX_RUNS_PER_DAY` / `AI_MIN_GAP_MINUTES` | 3600 / 7200 / 4 / 30 | irrigation safety limits |
| `AI_SATURATION_PERCENT` | 90 | soil moisture at or above: the first run moves to tomorrow |
| `AI_REUSE_*` | see `ai/config.js` | reuse distances, age and similarity threshold |

Everything else is in `ai/config.js`.

## Rollout

1. Deploy with `AI_DRY_RUN=true`. Enable AI on a test gadget, then call the admin endpoint:
   `POST /api/iotCloud/ai-run {"deviceId": "...", "mission": "BOTH", "dryRun": true}` and read the `aiSchedules` records.
2. Compare reused records with LLM records (`source` field) before trusting the reuse thresholds.
3. Set `AI_DRY_RUN=false`.

## Things to know

- The unique index `{deviceId, scheduleType, periodKey}` of `aiSchedules` fails to build if old documents without `periodKey` exist; empty the collection first.
- No AI schedule ever ends (`to = 0`): if the AI side fails silently, the last good schedules keep running. The model is never asked for an end date. Weekly and daily irrigation repeat until a newer plan replaces them; a `once` slot runs one time.
- `soilMoisture` is assumed to be 0-100 %. Readings outside the plausible ranges in `ai/config.js` are dropped.
- Tests: `node --test test/*.test.js` (no database, Arduino or Groq needed).
