# Journal

The owner's own words, kept verbatim, with mood and the open loops in them.

## Data

- Entity `journal_entry:<day>-<id>`: `at`, `day`, `text`, `mood` and `energy` (1 to 5 or null), `themes`, `people`, `places`, `summary`, `enriched`, `origin`, `docId`, and `notionPageId`, `notionHash` once mirrored.
- Entity `loop:<entryKey>-<n>`: `kind` (worry, todo, idea, waiting), `text`, `status` (open, parked, done), `action`, `nextCheck`, `reason`, `entryId`, `createdDay`, `closedDay`. Linked `from` its entry.
- Observations `mind.mood`, `mind.energy` per entry.

One model call per entry (`journal-enrich`) reads mood and themes, pulls loops, and decides for each: an action with a date, a date to check back, or nothing to do (parked, with the reason). It also closes listed open loops the entry says are handled. Entries written in the app are stored first and read in the background; `journal.backlog` (every 10 min) reads any that were missed.

Loop verbs: done, park, reopen, snooze (open, check date a week out or a given date). A done loop must be reopened before snoozing.

## Document kinds

`journal_page`: a photo or scan of a handwritten page, transcribed into an entry.

## Tools

`journal_write(text, at?)`, `journal_search(query)`, `journal_entries(from, to?)`, `loops(status?)`, `update_loop(id, verb, until?)`.

## Pages

`/journal`: write box, 30-day mood line, open loops, entries by day. `/journal/loops?status=open|parked|done`. JSON endpoints: `POST /journal/api/write {text}`, `POST /journal/api/loops/<id>/<done|park|reopen|snooze>`.

## Findings

- `journal.loops`, daily 09:00: each open loop whose check date came is an info finding, key `journal.loop-check.<loopKey>.<date>`; resolved when the loop is closed or parked.
- `journal.review`, Sundays 09:30: digest finding `journal.loop-review.<YYYY-Www>` when loops open 14+ days exist.

## Notion mirror

Optional. With `NOTION_TOKEN` and `NOTION_JOURNAL_DB` in `.env`, `journal.notion` (every 15 min) creates a page per enriched entry in that database (Name, Date, Mood, Themes; body = the text) and patches its properties when the entry changes. The journal here stays the source of truth.
