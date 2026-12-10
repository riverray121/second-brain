# Life admin

IDs, insurance, contracts, bills, and warranties, and the deadlines they imply.

## Data

- Record entities keyed by document id: `id_document`, `insurance_policy`, `contract`, `bill`, `warranty`, each with the extracted fields and `docId`. ID numbers are stored as their last 4 characters only.
- Entity `deadline:<key>`: `title`, `due`, `kind` (renewal, expiry, payment, notice, follow-up), `status` (open, done, snoozed), `note`, `docId`, `snoozedUntil`, `doneDay`. Keys from documents are `doc-<documentId>[-notice|-end]`, so reading a document again updates its deadlines in place.

## Document kinds and the deadlines they create

- `id_document`: renewal due at expiry; for a passport, 180 days before expiry.
- `insurance_policy`: renewal date.
- `lease_or_contract`: end minus the notice period (calendar months clamp to month end), and the end date.
- `bill`: due date, unless on autopay or already past.
- `warranty`: warranty end, if in the future.

## Findings

Each open deadline has at most one live finding, by days left: 90 or fewer `info`, 30 or fewer `digest`, 7 or fewer or overdue `urgent`. Keys are `admin.deadline.<key>.<90d|30d|7d>`, so each stage pushes at most once. Entering a later stage resolves the earlier one; done or snoozed resolves all. Job `admin.deadlines` runs daily at 08:30 and wakes snoozed deadlines on their date.

## Tools

`deadlines(status?)`, `add_deadline(title, due, kind, note?)`, `complete_deadline(id)`, `snooze_deadline(id, until)`.

## Pages

`/admin`: upcoming deadlines with days left, Done and Snooze, an add form, and records by kind. JSON endpoints: `POST /admin/api/deadlines`, `POST /admin/api/deadlines/<id>/done`, `POST /admin/api/deadlines/<id>/snooze` (a week).
