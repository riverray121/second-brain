import { all, type Db, run } from "./db.ts";
import { secret } from "./env.ts";
import { errorMessage, log } from "./log.ts";
import { nowIso } from "./time.ts";

/**
 * Push channels. Every channel whose secrets are set receives each push; a push is recorded once
 * per channel in `notification`, which is also what the daily push budget counts.
 *
 * - Home Assistant companion app: HA_URL, HA_TOKEN, HA_NOTIFY (e.g. `mobile_app_my_iphone`).
 * - Telegram: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID.
 */

export interface Push {
	title: string;
	body: string;
	/** Opens on tap. */
	url?: string;
}

interface Channel {
	id: string;
	ready: () => boolean;
	send: (p: Push) => Promise<void>;
}

const channels: Channel[] = [
	{
		id: "home-assistant",
		ready: () => Boolean(secret("HA_URL") && secret("HA_TOKEN") && secret("HA_NOTIFY")),
		send: async (p) => {
			const res = await fetch(`${secret("HA_URL")}/api/services/notify/${secret("HA_NOTIFY")}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${secret("HA_TOKEN")}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					title: p.title,
					message: p.body,
					data: p.url ? { url: p.url, clickAction: p.url, group: "second-brain" } : {},
				}),
				signal: AbortSignal.timeout(15_000),
			});
			if (!res.ok) throw new Error(`home assistant ${res.status}: ${await res.text()}`);
		},
	},
	{
		id: "telegram",
		ready: () => Boolean(secret("TELEGRAM_BOT_TOKEN") && secret("TELEGRAM_CHAT_ID")),
		send: async (p) => {
			const text = `*${escapeMd(p.title)}*\n${escapeMd(p.body)}${p.url ? `\n[Open](${p.url})` : ""}`;
			const res = await fetch(
				`https://api.telegram.org/bot${secret("TELEGRAM_BOT_TOKEN")}/sendMessage`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						chat_id: secret("TELEGRAM_CHAT_ID"),
						text,
						parse_mode: "MarkdownV2",
						disable_web_page_preview: true,
					}),
					signal: AbortSignal.timeout(15_000),
				},
			);
			if (!res.ok) throw new Error(`telegram ${res.status}: ${await res.text()}`);
		},
	},
];

function escapeMd(s: string): string {
	return s.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, "\\$&");
}

export class Notifier {
	readonly db: Db;

	constructor(db: Db) {
		this.db = db;
	}

	readyChannels(): string[] {
		return channels.filter((c) => c.ready()).map((c) => c.id);
	}

	/** Sends to every ready channel. Returns how many channels took it. */
	async push(p: Push): Promise<number> {
		let ok = 0;
		for (const c of channels.filter((ch) => ch.ready())) {
			let error: string | null = null;
			try {
				await c.send(p);
				ok++;
			} catch (err) {
				error = errorMessage(err);
				log.error("push failed", { channel: c.id, error });
			}
			run(
				this.db,
				"INSERT INTO notification (sent_at, channel, title, body, url, error) VALUES (?, ?, ?, ?, ?, ?)",
				nowIso(),
				c.id,
				p.title,
				p.body,
				p.url ?? null,
				error,
			);
		}
		if (ok === 0) log.warn("push reached no channel", { title: p.title });
		return ok;
	}

	/** Distinct pushes since an instant, counted once across channels. */
	countSince(iso: string): number {
		return all(
			this.db,
			"SELECT DISTINCT title, body FROM notification WHERE sent_at >= ? AND error IS NULL",
			iso,
		).length;
	}
}
