# Calendar

Reads the owner's Google Calendar, read-only, so appointments, trips, and bills inform the rest of the system.

## Source

- Google grant from `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`; it must include `calendar.events.readonly`. That scope reads events but not the calendar list, so calendars are named: `primary` plus the ids in `CALENDAR_IDS` (comma-separated, optional).
- Job `calendar.sync`, every 30 minutes when the secrets exist: every event instance (recurring events expanded) from 30 days back to 90 days ahead. Raw source `calendar.google`, kind `event`, keyed `<calendar>:<event id>`. An event in the window that Google no longer returns (cancelled, deleted) is removed.

## Entities

`event`, key `<calendar>:<event id>`:

| Prop                                                              | Meaning                                                                                                        |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| start, end                                                        | ISO instants for timed events; YYYY-MM-DD for all-day events (end inclusive, null for one day)                 |
| allDay, day, time                                                 | The owner's local start date and HH:MM (null all day)                                                          |
| sortKey                                                           | `<day> <time>`, all-day first                                                                                  |
| title, location, calendar, attendees, status, htmlLink, recurring | From Google                                                                                                    |
| kind                                                              | `medical`, `travel`, `money`, `work`, `social`, or `other`, by title and location rules in English and Chinese |

## Findings

| Key                        | Level  | When                                                                               |
| -------------------------- | ------ | ---------------------------------------------------------------------------------- |
| `calendar.medical.<event>` | digest | A medical appointment within 2 days: bring recent labs; lists open health findings |
| `calendar.flight.<event>`  | digest | A flight within 3 days: check passport and residence permit validity               |

Each resolves once its event has passed.

## Surfaces

- Page `/calendar`: the next 14 days by day.
- Today card "Next up": the next event today or tomorrow, only when one exists.
- Tools: `calendar_events(from, to, query?)`, `calendar_next(n?)`.
