# Health module ("Body")

A dated model of the owner's body built from devices, documents, and meals.

## Sources

| Source                   | Path in                                                                                                                                | Raw layer                                        | Ontology source                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------- |
| Health Auto Export (iOS) | `POST /health/ingest/hae` (bearer `BRAIN_TOKEN`), or JSON files in the iCloud Inbox                                                    | `health.hae` / `payload`, keyed by SHA-256       | `health.hae`                                                      |
| Apple Health export      | `export.zip` or `export.xml` in the vault, streamed line by line                                                                       | the vault file                                   | `health.apple`                                                    |
| Oura API v2              | job `health.oura`, every 6 h, needs `OURA_TOKEN`                                                                                       | `health.oura` / collection, keyed by document id | `health.oura`                                                     |
| Strava                   | job `health.strava`, every 6 h, OAuth at `/health/connect/strava` (`STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `STRAVA_REFRESH_TOKEN`) | `health.strava` / `activity`                     | `health.strava`                                                   |
| Garmin, Eight Sleep      | through Apple Health                                                                                                                   |                                                  |                                                                   |
| Documents                | extractors `lab_report`, `clinical_note`, `body_composition`, `vaccination_record`                                                     | `document.data`                                  | `health.labs`, `health.clinical`, `health.bodycomp`, `health.vax` |

Day values are stored at local noon of the day, one per metric, day, and source. When sources overlap, `dailyBest` takes the source earliest in `SOURCE_PRIORITY` (`metrics.ts`), so totals are never added across sources. Apple exports take, per day, the single device with the largest total. Workouts from two sources starting within 10 minutes are one workout.

## Metrics

`metrics.ts` lists every metric with unit and day rule. Main ones: `sleep.asleep|deep|rem|core|inbed|awake` (h), `hr.resting`, `hr.sleep_low` (bpm), `hrv.sdnn`, `hrv.rmssd` (ms), `activity.steps|active_kcal|exercise_min|distance_km`, `cardio.vo2max`, `body.weight` (kg), `body.fat_pct`, `resp.rate`, `spo2.avg`, `bp.systolic|diastolic`, `lab.<biomarker>` (unit as reported, reference range and flag in `meta`). Nutrition is read from `nutrition.kcal|protein_g|carbs_g|fat_g|fiber_g|sugar_g|sodium_mg`, one observation per meal, written by the food module.

Entities: `workout`, `lab_panel`, `clinical_visit`, `condition`, `medication`, `recommendation`, `vaccination`, and `body:me` (the stored model).

## Body model

`model.ts` is a pure function of the data. Systems: sleep, heart and recovery, activity and fitness, body composition, nutrition, blood and labs (by panel). Each has a status (good, watch, alert, unknown), 7/30/90-day averages, trend, the date of its freshest data, and the data that would fill its gap. Thresholds are constants with their source. Age, BMI, BMR (Mifflin-St Jeor), and TDEE come from `person:me` and the data. Lab status uses the report's own range first, then `labs.ts` when the unit matches; critical limits come from `labs.ts`.

## Jobs and findings

- `health.daily` (07:00): stores `body:me`, raises rule findings, resolves cleared ones, and makes a follow-up from a visit note urgent within 3 days of its date.
- `health.review` (1st of the month, 09:00): one model call reads the model and raises at most three digest findings.
- Rule keys (`health.rule.*`) carry the month, so a lasting condition yields one finding a month: short sleep, resting heart rate above baseline, HRV down, very low steps, weight change (info), lab out of range (digest), critical lab (urgent), no or stale labs (info).

## Surfaces

- Pages: `/health`, `/health/labs`, `/health/workouts`, `/health/metric/<metric>`.
- MCP tools: `body_model`, `health_metric`, `labs`, `workouts`, `health_connect_status`.
- Home card: last night's sleep with 14 nights of trend.
- `rebuild`: deletes every `health.*` source and replays raw payloads, Apple exports, and stored document extractions.
