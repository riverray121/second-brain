import { all, type Db, one, run } from "./db.ts";
import { nowIso } from "./time.ts";

/**
 * The raw layer: what each source sent, unchanged and append-only. Derived rows (entities,
 * observations) point back to it, and a module's `rebuild` replays it, so a new model of the data
 * never needs a new fetch.
 */
export class RawStore {
	readonly db: Db;

	constructor(db: Db) {
		this.db = db;
	}

	/** Stores a payload once per (source, kind, externalId). A changed payload replaces the old one. */
	put(
		source: string,
		kind: string,
		externalId: string,
		payload: unknown,
	): { id: number; changed: boolean } {
		const text = JSON.stringify(payload);
		const existing = one<{ id: number; payload: string }>(
			this.db,
			"SELECT id, payload FROM raw WHERE source = ? AND kind = ? AND external_id = ?",
			source,
			kind,
			externalId,
		);
		if (existing) {
			if (existing.payload === text) return { id: existing.id, changed: false };
			run(
				this.db,
				"UPDATE raw SET payload = ?, fetched_at = ? WHERE id = ?",
				text,
				nowIso(),
				existing.id,
			);
			return { id: existing.id, changed: true };
		}
		const r = run(
			this.db,
			"INSERT INTO raw (source, kind, external_id, payload, fetched_at) VALUES (?, ?, ?, ?, ?)",
			source,
			kind,
			externalId,
			text,
			nowIso(),
		);
		return { id: r.id, changed: true };
	}

	*iterate(
		source: string,
		kind?: string,
	): Generator<{ id: number; kind: string; externalId: string; payload: unknown }> {
		let after = 0;
		for (;;) {
			const rows = all<{ id: number; kind: string; external_id: string; payload: string }>(
				this.db,
				`SELECT id, kind, external_id, payload FROM raw WHERE source = ?${kind ? " AND kind = ?" : ""} AND id > ? ORDER BY id LIMIT 500`,
				...(kind ? [source, kind, after] : [source, after]),
			);
			if (rows.length === 0) return;
			for (const r of rows) {
				after = r.id;
				yield { id: r.id, kind: r.kind, externalId: r.external_id, payload: JSON.parse(r.payload) };
			}
		}
	}

	sources(): { source: string; kind: string; n: number; last: string }[] {
		return all(
			this.db,
			"SELECT source, kind, COUNT(*) n, MAX(fetched_at) last FROM raw GROUP BY source, kind ORDER BY source, kind",
		);
	}
}
