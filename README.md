# Second Brain

A personal ontology and digital twin: a private, always-on model of your life. Hand it anything, ask it anything.

| Module     | Tracks                                      |
| ---------- | ------------------------------------------- |
| Body       | Sleep, heart, activity, labs                |
| Food       | Meals from a photo                          |
| Money      | Every account, categorized, monthly reports |
| Taxes      | Forms, deadlines, a packet for filing       |
| Journal    | Thoughts in, open loops out                 |
| Life admin | Renewals and expiry dates                   |
| Actions    | Messages, orders, reminders, on approval    |

One SQLite file. Claude for judgment. Web, MCP, and Telegram on the same tools.

```sh
pnpm install
cp config/brain.example.yaml config/brain.yaml
scripts/install.sh
```

Design in [`docs/`](docs/index.md).
