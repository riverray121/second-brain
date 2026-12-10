# Second Brain: Design

An ontology of one person's life, in the style of Foundry: raw sources become typed, linked, dated objects, and those objects together form a digital twin of the owner that can answer for them and act for them.

The owner offloads the low-reward, high-effort work of tracking their own life. The system collects from every source it can reach, keeps one store, turns documents into data, and speaks up rarely: only when something is worth the owner's attention. At any moment the owner can ask anything about themselves or hand anything over.

| Doc               | Covers                                                               |
| ----------------- | -------------------------------------------------------------------- |
| `architecture.md` | Layers, the module contract, surfaces, jobs, delivery policy         |
| `setup.md`        | Install, secrets, connecting each source, phone access               |
| `modules/*.md`    | One per module: what it tracks, entity types, metrics, tools, routes |

## Principles

1. One ontology. Every source feeds the same objects, links, and observations; a new module adds to that model, not a separate app.
2. One store. Everything is in `data/brain.sqlite` and `data/vault/`. Nothing else holds state.
3. Raw first. What a source sent is kept as it came (`raw`); everything derived can be rebuilt from it.
4. Modules are replaceable. A module talks to the rest only through the ontology, the vault, findings, and actions.
5. Three surfaces, one tool layer. The web app's capture box, Claude Code, and Hermes on Telegram all use the same MCP tools.
6. Quiet by default. At most two pushes a day, none in quiet hours, one weekly digest, one monthly money report.
7. Nothing outward without a yes. Money and messages to people wait for approval.
