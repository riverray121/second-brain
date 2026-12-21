# Setup

## Install

1. `pnpm install`, then copy `config/brain.example.yaml` to `config/brain.yaml` (ignored by git) and set the owner, paths, and `publicUrl`.
2. `.env` at the repo root (mode 600):

| Key                                                             | Purpose                                                                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `BRAIN_TOKEN`                                                   | MCP and webhook bearer token. `openssl rand -hex 32`.                                                                                      |
| `TAILSCALE_OWNER_LOGIN`                                         | The only tailnet login the app accepts through Tailscale Serve.                                                                            |
| `HA_URL`, `HA_TOKEN`, `HA_NOTIFY`                               | Pushes through the Home Assistant companion app (`notify.<HA_NOTIFY>`).                                                                    |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`                        | Optional second push channel.                                                                                                              |
| `BACKUP_TARGET`                                                 | rsync destination for `data/`, e.g. `backup-host:backups/second-brain/`.                                                                   |
| `PHONE_REMOTE_URL`                                              | Optional link to a full manual remote for the Android phone (ws-scrcpy), shown on the Phone page.                                          |
| `HERMES_ASSISTANT`                                              | Command that runs the Hermes profile used for screen actions (LINE, WhatsApp, Safari).                                                     |
| `SCREEN_QUEUE`                                                  | Optional: the `screenctl` command, so screen actions wait their turn with other programs on the host                                       |
| `CLAUDE_CODE_OAUTH_TOKEN`                                       | Optional long-lived token from `claude setup-token`, passed to every `claude` call so they keep working after the desktop sign-in expires. |
| `PDF_PASSWORDS`                                                 | Comma-separated passwords tried on protected PDFs (bank statements).                                                                       |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN` | Read-only Gmail grant for the `mail` module.                                                                                               |
| Connector keys                                                  | See each module's doc and the Connections page.                                                                                            |

3. `scripts/install.sh` from the logged-in desktop session. It installs the LaunchAgent `com.secondbrain.worker` and `tailscale serve --https=10000`.
4. The first Inbox scan asks for iCloud Drive access for `node`: allow it.

## Claude Code

Registered at user scope on each machine:

```
claude mcp add --scope user --transport http second-brain <url>/mcp --header "Authorization: Bearer <BRAIN_TOKEN>"
```

The host Mac uses `http://127.0.0.1:4400`; other machines use the tailnet URL. The `second-brain` skill in `~/.claude/skills/` tells every session how to use it. Sessions started from the Claude app through `claude remote-control` on the host Mac have it too.

## Hermes

A Hermes profile (e.g. `brain`) with `hermes/SOUL.md` and the MCP server from `hermes/config.snippet.yaml`. Telegram needs its own bot: create one with BotFather, put `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USERS` in `~/.hermes/profiles/brain/.env`, add the `platforms.telegram` block, and start its gateway.

## Phone

Open the app's `publicUrl` (from `config/brain.yaml`) in Safari with Tailscale on, then Share, Add to Home Screen.

Sending from the iPhone without the app: save any file to iCloud Drive, `Second Brain/Inbox`.
