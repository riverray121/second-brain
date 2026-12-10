import { all, type Db, json, one, type Param, run } from "./db.ts";
import { nowIso } from "./time.ts";

/**
 * Insights are the system's findings about the owner's life. They are few and worth reading:
 * - `urgent`: pushed to the phone at once (inside the daily push budget, outside quiet hours).
 * - `digest`: collected into the weekly digest.
 * - `info`: shown in the app only.
 *
 * A key names a finding, not an occurrence: raising the same key again updates the text and never
 * pushes twice. A finding that recurs per period carries the period in its key
 * (`finance.overspend.2026-12.dining`). A dismissed key stays dismissed.
 */

export type InsightLevel = "urgent" | "digest" | "info";
export type InsightStatus = "open" | "seen" | "done" | "dismissed" | "resolved";

export interface Suggestion {
	label: string;
	/** An action the owner can start with one tap. */
	action?: { adapter: string; params: Record<string, unknown> };
	/** Or a page to open. */
	href?: string;
}

export interface InsightInput {
	key: string;
	module: string;
	level: InsightLevel;
	title: string;
	body: string;
	evidence?: string[];
	suggestions?: Suggestion[];
	expiresAt?: string | null;
}

export interface Insight extends InsightInput {
	id: number;
	status: InsightStatus;
	createdAt: string;
	updatedAt: string;
	deliveredAt: string | null;
}

interface InsightRow {
	id: number;
	key: string;
	module: string;
	level: InsightLevel;
	title: string;
	body: string;
	evidence: string | null;
	suggestions: string | null;
	status: InsightStatus;
	created_at: string;
	updated_at: string;
	delivered_at: string | null;
	expires_at: string | null;
}

function toInsight(r: InsightRow): Insight {
	return {
		id: r.id,
		key: r.key,
		module: r.module,
		level: r.level,
		title: r.title,
		body: r.body,
		evidence: json<string[]>(r.evidence, []),
		suggestions: json<Suggestion[]>(r.suggestions, []),
		status: r.status,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
		deliveredAt: r.delivered_at,
		expiresAt: r.expires_at,
	};
}

export class Insights {
	readonly db: Db;

	constructor(db: Db) {
		this.db = db;
	}

	raise(i: InsightInput): Insight {
		const now = nowIso();
		const existing = one<InsightRow>(this.db, "SELECT * FROM insight WHERE key = ?", i.key);
		if (existing && (existing.status === "dismissed" || existing.status === "done")) {
			return toInsight(existing);
		}
		if (existing) {
			const escalated = existing.level !== "urgent" && i.level === "urgent";
			run(
				this.db,
				`UPDATE insight SET level = ?, title = ?, body = ?, evidence = ?, suggestions = ?, expires_at = ?,
				 status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END,
				 delivered_at = CASE WHEN ? THEN NULL ELSE delivered_at END, updated_at = ? WHERE id = ?`,
				i.level,
				i.title,
				i.body,
				JSON.stringify(i.evidence ?? []),
				JSON.stringify(i.suggestions ?? []),
				i.expiresAt ?? null,
				escalated ? 1 : 0,
				now,
				existing.id,
			);
			return this.byId(existing.id) as Insight;
		}
		const { id } = run(
			this.db,
			`INSERT INTO insight (key, module, level, title, body, evidence, suggestions, status, created_at, updated_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
			i.key,
			i.module,
			i.level,
			i.title,
			i.body,
			JSON.stringify(i.evidence ?? []),
			JSON.stringify(i.suggestions ?? []),
			now,
			now,
			i.expiresAt ?? null,
		);
		return this.byId(id) as Insight;
	}

	/** Marks a finding whose condition cleared. It reopens if raised again. */
	resolve(key: string): void {
		run(
			this.db,
			"UPDATE insight SET status = 'resolved', updated_at = ? WHERE key = ? AND status IN ('open', 'seen')",
			nowIso(),
			key,
		);
	}

	/** Resolves every open finding of a module whose key starts with `prefix` and is not in `keep`. */
	resolveMissing(prefix: string, keep: Set<string>): void {
		for (const r of all<{ key: string }>(
			this.db,
			"SELECT key FROM insight WHERE key LIKE ? AND status IN ('open', 'seen')",
			`${prefix}%`,
		)) {
			if (!keep.has(r.key)) this.resolve(r.key);
		}
	}

	setStatus(id: number, status: InsightStatus): Insight {
		run(
			this.db,
			"UPDATE insight SET status = ?, updated_at = ? WHERE id = ?",
			status,
			nowIso(),
			id,
		);
		const i = this.byId(id);
		if (!i) throw new Error(`no insight ${id}`);
		return i;
	}

	byId(id: number): Insight | undefined {
		const r = one<InsightRow>(this.db, "SELECT * FROM insight WHERE id = ?", id);
		return r ? toInsight(r) : undefined;
	}

	list(
		opts: { status?: InsightStatus[]; module?: string; level?: InsightLevel; limit?: number } = {},
	): Insight[] {
		const clauses = ["(expires_at IS NULL OR expires_at > ?)"];
		const params: Param[] = [nowIso()];
		const statuses = opts.status ?? ["open", "seen"];
		clauses.push(`status IN (${statuses.map(() => "?").join(",")})`);
		params.push(...statuses);
		if (opts.module) {
			clauses.push("module = ?");
			params.push(opts.module);
		}
		if (opts.level) {
			clauses.push("level = ?");
			params.push(opts.level);
		}
		return all<InsightRow>(
			this.db,
			`SELECT * FROM insight WHERE ${clauses.join(" AND ")}
			 ORDER BY CASE level WHEN 'urgent' THEN 0 WHEN 'digest' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?`,
			...params,
			opts.limit ?? 100,
		).map(toInsight);
	}

	undeliveredUrgent(): Insight[] {
		return all<InsightRow>(
			this.db,
			`SELECT * FROM insight WHERE level = 'urgent' AND status = 'open' AND delivered_at IS NULL
			 AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at`,
			nowIso(),
		).map(toInsight);
	}

	markDelivered(ids: number[]): void {
		const now = nowIso();
		for (const id of ids) run(this.db, "UPDATE insight SET delivered_at = ? WHERE id = ?", now, id);
	}
}
