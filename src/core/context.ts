import type { Actions } from "./actions.ts";
import type { Config } from "./config.ts";
import { type Db, json, one, run } from "./db.ts";
import type { Insights } from "./insights.ts";
import type { Llm } from "./llm.ts";
import type { BrainModule } from "./module.ts";
import type { Notifier } from "./notify.ts";
import type { Ontology } from "./ontology.ts";
import type { RawStore } from "./raw.ts";
import type { Scheduler } from "./scheduler.ts";
import { localDay, nowIso } from "./time.ts";
import type { Doc, Vault } from "./vault.ts";

/** Everything a module may use. Modules receive this and nothing else. */
export interface Ctx {
	root: string;
	cfg: Config;
	db: Db;
	onto: Ontology;
	raw: RawStore;
	vault: Vault;
	llm: Llm;
	insights: Insights;
	actions: Actions;
	notify: Notifier;
	scheduler: Scheduler;
	kv: Kv;
	/** Today's date in the owner's time zone. */
	today: () => string;
	/** Absolute URL of a page, for links in pushes. */
	url: (path: string) => string;
	modules: () => BrainModule[];
	/** Stores a file in the vault and queues it to be read, like any upload. */
	ingest: (path: string, opts: { origin: string; note?: string | null; filename?: string }) => Doc;
}

export class Kv {
	readonly db: Db;

	constructor(db: Db) {
		this.db = db;
	}

	get<T>(key: string, fallback: T): T {
		const r = one<{ v: string }>(this.db, "SELECT v FROM kv WHERE k = ?", key);
		return r ? json<T>(r.v, fallback) : fallback;
	}

	set(key: string, value: unknown): void {
		run(
			this.db,
			"INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at",
			key,
			JSON.stringify(value),
			nowIso(),
		);
	}
}

export function todayIn(tz: string): string {
	return localDay(new Date(), tz);
}
