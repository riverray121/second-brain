# Second Brain

A private, always-on model of one person's life on the host Mac: health and body, food, money, taxes, documents, journal and open loops, life admin deadlines, and actions taken on the owner's behalf. Read `docs/index.md` for the design.

## Stack

- TypeScript run directly by Node 26 (type stripping, no build step). pnpm.
- SQLite through `node:sqlite`. Hono for the web app. MCP over streamable HTTP. Zod at every boundary.
- Judgment runs through the local `claude` CLI (`src/core/llm.ts`).

## Commands

- Install: `pnpm install`
- Check all (run before every commit): `pnpm check` (biome, tsc, node:test)
- Run in the foreground: `pnpm start`
- Install or reinstall the service: `scripts/install.sh`. Restart it on the checked-out code: `scripts/restart.sh`. Log: `data/logs/worker.log`.

## Code rules

- Type stripping: no enums, no namespaces, no parameter properties; `import type` for types; `.ts` in import paths.
- Modules never import each other. They share the ontology, the vault, insights, and actions through `Ctx`. A module is one folder in `src/modules/` plus one line in `src/modules/index.ts` and `config/brain.yaml`.
- Core (`src/core/`) never imports a module, a surface, or the UI.
- Every external payload goes into `ctx.raw` before it becomes entities or observations, so `rebuild` can rederive it.
- Pages use `src/ui/kit.ts` only. New visual patterns go into the kit and `app.css`, not into a module.
- Findings are few. Use `info` unless the owner would want to know this week (`digest`) or today (`urgent`). Keys name the finding, with the period when it recurs.
- Fail loudly. No empty catch blocks, no silent fallbacks, no `any`.
- Comments explain a non-obvious why and read the same on any day. No em dashes anywhere.
- Tests: node:test in `test/`, through public interfaces, with `test/helpers.ts` (in-memory database). No model calls or network in tests.

## Git

- Remote: `origin` on GitHub, public. Push to `origin main` after every commit that passes `pnpm check`.
- Nothing personal is ever committed: no names, hosts, addresses, tokens, or real data. Machine and owner settings live in the ignored `config/brain.yaml` (copy `config/brain.example.yaml`) and `.env`. Test data is invented.
- Conventional commits, one line: `feat(health): oura connector`. No body. No AI attribution of any kind.
- `.env` and `data/` are never committed.

## Safety

- Actions that spend money or message a person always wait for the owner's approval (`needsApproval`).
- Never run an action adapter for real while developing.
