# Second Brain

A private, always-on model of your life. Hand it anything, ask it anything.

- **Body** sleep, heart, activity, labs
- **Food** meals from a photo
- **Money** every account, categorized, monthly reports
- **Taxes** forms, deadlines, a packet for filing
- **Journal** thoughts in, open loops out
- **Life admin** renewals and expiry dates
- **Actions** messages, orders, reminders, on approval

One SQLite file. Claude for judgment. Web, MCP, and Telegram on the same tools.

```sh
pnpm install
cp config/brain.example.yaml config/brain.yaml
scripts/install.sh
```

Design in [`docs/`](docs/index.md).
