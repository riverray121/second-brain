# Taxes (tax)

Keeps every tax form by year, derives which forms to expect, tracks deadlines including the rules for a US citizen living abroad, and exports a packet for TurboTax or an accountant. Code: `src/modules/tax/`. The module reads finance data only through the ontology (`account`, `txn`, `balance`, `fx.<CUR>`; see `finance.md`).

## Ontology

| Type       | Key                                             | Props                                                                                                                                                                                                                        |
| ---------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tax_doc`  | `<year>-<form slug>-<payer slug>`, source `tax` | year, form, payer, country, currency, doc (vault id), wages, federalWithheld, stateWithheld, foreignTaxPaid, interest, ordinaryDividends, proceeds, costBasis, otherIncome; returns add formsIncluded, agi, totalTax, refund |
| `tax_year` | `<year>`                                        | the computed checklist: expected (with received doc), received, deadlines, fbar, form8938, considerations                                                                                                                    |

Forms: W-2, 1099-INT, 1099-DIV, 1099-B, 1099-NEC, 1099-MISC, 1099-K, 1099-R, 1099 consolidated, 1098, 1098-T, 1095, 5498, TW withholding statement, Return (US), Return (TW), Other. Extractors: `tax_form`, `tax_return`.

## Checklist

The filing year is the previous calendar year through October and the current year in November and December.

Expected documents:

- A US brokerage account: a consolidated 1099, usually by February 15.
- A US checking or savings account with 10 or more in interest during the year: a 1099-INT by January 31.
- A W-2 last year: a W-2 from the same employer by January 31.
- A Taiwan withholding statement last year: another by February 10.
- 1099 forms listed on last year's US return.
- Owner overrides in kv `tax.expect.<year>` (tool `tax_expect`).

A received form satisfies an expectation with the same form family (any 1099 satisfies a brokerage 1099) and a payer sharing a word.

## Rules (US citizen abroad)

Applied when `person:me` citizenships include US and the location is outside the US. Source URLs are in `SOURCES` in `rules.ts`.

- US return due June 15 (automatic two-month extension; interest from April 15); April 15 otherwise.
- FBAR (FinCEN 114) when the sum of each foreign account's highest balance in the year exceeds USD 10,000. Foreign means `account.country` is not US. Balances convert with the system's rates; the filing itself uses Treasury's year-end rate. Due October 15 (April 15 with automatic extension).
- Form 8938 may apply above USD 200,000 at year end or 300,000 at any time (single filer abroad).
- Considerations listed: Foreign Earned Income Exclusion (Form 2555), Foreign Tax Credit (Form 1116).
- Taiwan return May 1 to 31 when the owner lives in Taiwan or has Taiwanese accounts or forms.

Done deadlines are kept in kv `tax.done.<year>` (tool `tax_mark_done`, or the page button).

## Findings (January through October)

| Key                                 | Level  | When                                     |
| ----------------------------------- | ------ | ---------------------------------------- |
| `tax.missing.<year>.<form>:<payer>` | digest | a week after its usual availability date |
| `tax.deadline.<year>.<id>.30`       | digest | 30 days or less before an open deadline  |
| `tax.deadline.<year>.<id>.7`        | urgent | 7 days or less                           |
| `tax.fbar.<year>`                   | digest | FBAR test over the threshold             |

Job `tax.watch` runs daily at 08:00.

## Surfaces

- Pages: `/tax` (filing year), `/tax/:year`, `/tax/:year/packet.zip`. JSON: `POST /tax/api/done {year, id}`.
- MCP tools: `tax_status`, `tax_documents`, `tax_packet`, `tax_expect`, `tax_mark_done`.
- Packet: every tax document of the year renamed `<form>-<payer>` plus `summary.md`, zipped to `data/cache/tax-packet-<year>.zip`.
- TurboTax has no API; the packet is entered or uploaded by the owner.
