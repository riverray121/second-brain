# Money (finance)

Tracks every account, transaction, balance, budget, and subscription, and writes a monthly report with behavior changes. Code: `src/modules/finance/`.

## Ontology

| Type / metric          | Key / source                                                                                               | Props                                                                                                                                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `account`              | `<institution slug>-<mask or name slug>` (SimpleFIN accounts keep their key across syncs by `simplefinId`) | institution, name, type (checking, savings, credit, brokerage, cash, other), currency, mask, country (two letters; `TW` for Taiwanese banks and TWD), source, simplefinId, holdings, holdingsAsOf                                                      |
| `txn`                  | hash of source and external id; linked `in` its account                                                    | date, amount (signed, negative is money out), currency, amountHome, merchant (normalized), description (raw), category, categorySource (owner, rule, auto, llm, source), account (entity id), pending, transfer, source, externalId, receiptDoc, docId |
| `budget`               | category slug, source `owner`                                                                              | category, monthly (home currency)                                                                                                                                                                                                                      |
| `subscription`         | merchant slug                                                                                              | merchant, cadence (weekly, monthly, yearly), amount, currency, amountHome, previousAmount, firstSeen, lastDate, nextDate, charges                                                                                                                      |
| `report`               | `YYYY-MM`                                                                                                  | totals, categories vs budget and 3-month average, top merchants, changes, subscriptions, net worth, headline, recommendations                                                                                                                          |
| observation `balance`  | entity_id = account id, source `finance:<account id>`                                                      | value in the account currency, signed (a card balance owed is negative); meta.home is the home-currency value                                                                                                                                          |
| observation `fx.<CUR>` | source `finance.fx`                                                                                        | units of CUR per 1 USD                                                                                                                                                                                                                                 |
| observation `networth` | source `finance`                                                                                           | home currency, one per day recorded                                                                                                                                                                                                                    |

Spending excludes transfers and the categories Income, Transfers, and Investments; refunds reduce spending. Income is the Income category without transfers.

Raw layer: `finance.simplefin` (each response), `finance.file` (each parsed export, keyed by document id), `finance.fx`. Model-read statements and receipts are replayed from their documents' stored `data`. `rebuild` deletes every derived row and replays all three.

## Sources

| Source           | How                                                                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SimpleFIN Bridge | `SIMPLEFIN_ACCESS_URL` in `.env`. `connect_simplefin(setup_token)` claims a token. Job `finance.simplefin` every 6 hours, 90 days back on first sync, 10 days of overlap after.                                                |
| Exchange rates   | open.er-api.com, job `finance.fx` every 12 hours. Rates for currencies seen before the first fetch use the earliest known rate.                                                                                                |
| OFX, QFX         | Parsed by code.                                                                                                                                                                                                                |
| CSV              | Known shapes: Apple Card, Chase card, Chase bank, Wells Fargo (headerless), Robinhood activity. Any other CSV gets a column mapping from the model once per header signature (kv `finance.csvmap.<sig>`), including ROC dates. |
| PDFs and photos  | Extractors `bank_statement`, `card_statement`, `brokerage_statement`, `receipt`. Password-protected PDFs use core `PDF_PASSWORDS`.                                                                                             |

A transaction already stored by another source (same institution, same amount and currency, within two days, merchant sharing a word) is not stored again. A receipt attaches to its matching transaction (same currency and amount, 3 days before to 5 days after). A receipt paid in cash with no match becomes a cash transaction; any other unmatched receipt waits as a `receipt` entity (merchant, date, amount, currency, docId, matchedTxn) and `finance.categorize` matches it when its transaction arrives, so a card charge is never counted twice.

## Categorization

1. Transfer patterns (card payments, own-account transfers) mark `transfer` and category Transfers.
2. Merchant rules in kv `finance.rules`. An owner correction (`recategorize`, or the transaction page) is a rule and rewrites every transaction from that merchant.
3. Built-in patterns.
4. Job `finance.categorize` (every 30 minutes): pairs opposite amounts across the owner's accounts within three days as transfers, then asks the model about up to 80 unknown merchants in one call; answers become rules.

## Jobs

| Job                  | Schedule                  | Does                                                   |
| -------------------- | ------------------------- | ------------------------------------------------------ |
| `finance.simplefin`  | every 6 h, when connected | sync                                                   |
| `finance.fx`         | every 12 h                | rates, then converts transactions missing `amountHome` |
| `finance.categorize` | every 30 min              | transfers and categories                               |
| `finance.watch`      | every 3 h                 | net worth, subscriptions, findings                     |
| `finance.report`     | day 1, 09:00              | last month's report, one push with the link            |

## Findings

| Key                                             | Level                   | When                                                                       |
| ----------------------------------------------- | ----------------------- | -------------------------------------------------------------------------- |
| `finance.overspend.<month>.<category>`          | digest                  | from day 8, a category projects over 115% of its budget (or typical month) |
| `finance.large.<txn>`                           | digest, urgent at 1,500 | a charge of 500 or more in the home currency in the last 3 days            |
| `finance.duplicate.<txn>`                       | digest, urgent at 200   | same merchant, amount, day, and account twice                              |
| `finance.subscription-new.<merchant>`           | digest                  | a recurring charge that started in the last 75 days                        |
| `finance.subscription-raise.<merchant>.<month>` | digest                  | a subscription's latest charge is over 2% above the previous               |
| `finance.fees.<month>`                          | digest                  | fees or interest in the last 30 days                                       |
| `finance.low-balance.<account>`                 | urgent                  | a checking balance under 300                                               |
| `finance.uncategorized`                         | info                    | more than 25 uncategorized transactions                                    |
| `finance.simplefin-stale`                       | info                    | no sync in 3 days, or the bridge reports errors                            |

## Surfaces

- Pages: `/finance` (month), `/finance/transactions`, `/finance/txn/:key`, `/finance/accounts`, `/finance/budgets`, `/finance/reports`, `/finance/reports/:month`. JSON: `POST /finance/api/recategorize {id, category}`, `POST /finance/api/budget {category, monthly}`.
- MCP tools: `spending`, `transactions`, `recategorize`, `set_budget`, `accounts`, `net_worth`, `subscriptions`, `finance_report`, `connect_simplefin`.

## Owner steps per institution

- US banks, cards, and brokerages: buy SimpleFIN Bridge access at beta-bridge.simplefin.org, connect them there, paste the setup token in the capture box or call `connect_simplefin`.
- Apple Card and Apple Cash: Wallet > Apple Card > Card Balance > a statement > Export Transactions (CSV or OFX) to iCloud Drive > Second Brain > Inbox, monthly.
- Any bank's e-statement PDFs (any language): to the Inbox, or picked up from Gmail by the mail module; statement passwords in `PDF_PASSWORDS`.
- Brokerage statements and activity CSVs: to the Inbox when wanted; balances come from SimpleFIN.
