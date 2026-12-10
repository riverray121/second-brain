# Architecture

```
 sources                       core                                  surfaces
 ───────                       ────                                  ────────
 Health Auto Export ─┐                                          ┌─ web app (capture box, pages)
 Apple Health zip    │    raw ──► ontology ◄── modules ──►      ├─ MCP  ─┬─ Claude Code (both Macs, Claude app)
 Oura, Strava        ├──► (as     entities     health, food,    │        ├─ Hermes `brain` (Telegram)
 SimpleFIN, FX       │    sent)   links        finance, tax,    │        └─ capture-box agent turns
 files: iCloud Inbox,│            observations journal, admin,  └─ pushes (Home Assistant app, Telegram)
 app uploads, MCP ───┘    vault ──► intake      act
                                  insights   actions
```

## Layers

| Layer     | Code                | Holds                                                                                                                                               |
| --------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Raw       | `core/raw.ts`       | Each source payload as it came, keyed by source, kind, external id.                                                                                 |
| Ontology  | `core/ontology.ts`  | Entities `<type>:<key>` with JSON props, typed links, dated observations (`metric`, `at`, local `day`, value or text).                              |
| Vault     | `core/vault.ts`     | Every file once, by SHA-256, with its document row and full-text index.                                                                             |
| Intake    | `core/intake.ts`    | File to knowledge: a module's handler (deterministic import), or text extraction, classification into a registered kind, and that kind's extractor. |
| Insights  | `core/insights.ts`  | Findings with level `urgent`, `digest`, or `info`, keyed so they never repeat.                                                                      |
| Actions   | `core/actions.ts`   | Proposed, approved, running, done, failed, cancelled. Adapters decide what needs approval.                                                          |
| Scheduler | `core/scheduler.ts` | Interval and local-time jobs; `job_run` decides the next run, so restarts neither skip nor repeat.                                                  |
| Money     | `core/money.ts`     | Exchange rates as `fx.<CUR>` observations (units per USD) and the one conversion every module uses.                                                 |
| LLM       | `core/llm.ts`       | `claude -p` with a JSON schema, or an agent turn with the system's own MCP tools.                                                                   |

## Module contract

`core/module.ts`. A module declares any of: migrations, jobs, action adapters, file handlers, document extractors, MCP tools, routes under `/<id>`, a Today card, a plain-text brief, its connections, daily series for cross-domain patterns, and a rebuild. A module can file a document itself with `ctx.ingest`. Modules are listed in `src/modules/index.ts`; `config/brain.yaml` chooses which run. A module left out keeps its data.

Replacing a module: write the new one against the same entity types and metric names (documented in its `docs/modules/<id>.md`), switch it in config, run `rebuild`.

## Surfaces

- Web app on 127.0.0.1:4400, served to the tailnet by Tailscale Serve on :10000. A forwarded request must carry the owner's `Tailscale-User-Login`.
- MCP at `/mcp`, bearer `BRAIN_TOKEN`. Core tools: `overview`, `sql` (read-only), `metrics`, `series`, `entities`, `entity`, `search_documents`, `documents`, `document`, `ingest_file`, `ingest_text`, `log`, `me`, `update_me`, `remember`, `insights`, `update_insight`, `action_catalog`, `propose_action`, `approve_action`, `cancel_action`, `actions`, `system_status`, `run_job`, `rebuild`, `retry_document`. Modules add their own.
- The capture box (`surfaces/agent.ts`) runs one agent turn per message with those tools; the thread is the `conversation` table.

## Core jobs

| Job             | When                   | Does                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core.inbox`    | every minute           | Takes settled files from iCloud Drive `Second Brain/Inbox`, files them, moves them to `Archive/<YYYY-MM>/`.                                                                                                                                                                                                                                                   |
| `core.intake`   | every 5 min            | Reads pending documents.                                                                                                                                                                                                                                                                                                                                      |
| `core.actions`  | every minute           | Runs approved actions one at a time.                                                                                                                                                                                                                                                                                                                          |
| `core.deliver`  | every 10 min           | Pushes urgent findings: budget `maxPushesPerDay`, never in quiet hours, several at once become one push.                                                                                                                                                                                                                                                      |
| `core.watchdog` | every 30 min           | A job failing 3 runs in a row becomes a finding; it resolves on recovery.                                                                                                                                                                                                                                                                                     |
| `core.digest`   | Sunday 10:00           | Weekly note from every module's brief and open findings, at most five items.                                                                                                                                                                                                                                                                                  |
| `core.backup`   | daily 04:00            | `VACUUM INTO data/backups/` (14 kept); rsync of `data/` to `BACKUP_TARGET`.                                                                                                                                                                                                                                                                                   |
| `core.repair`   | every 30 min           | A job failing 3 runs in a row goes to Claude Code in a worktree (`core/heal.ts`), once a day per job. A code fix merges only if `pnpm check` passes and main has not moved, is pushed to `origin`, then the worker restarts. A cause outside the code becomes a finding for the owner. The MCP tool `repair` does the same for a problem the owner describes. |
| `core.patterns` | 2nd of the month 10:00 | Correlates every module's daily series across modules (same day and next day, at least 21 days, abs(r) of 0.35 or more); the model words at most three as findings (`core/patterns.ts`).                                                                                                                                                                      |
