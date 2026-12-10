import { all, type Db, json, one, type Param, run, tx } from "./db.ts";
import { localDay, nowIso } from "./time.ts";

/**
 * The ontology: every module describes the owner's life as
 * - entities: things with identity (an account, a transaction, a meal, a lab panel, a person),
 * - links: typed edges between entities (a transaction `in` an account, a lab panel `from` a document),
 * - observations: dated measurements and facts (weight on a day, a lab value, a balance).
 *
 * Entity ids are `<type>:<key>`, stable and readable, so modules and tools can name things without
 * a lookup.
 */

export type Props = Record<string, unknown>;

export interface Entity<P extends Props = Props> {
	id: string;
	type: string;
	key: string;
	title: string | null;
	props: P;
	source: string;
	createdAt: string;
	updatedAt: string;
}

export interface EntityInput<P extends Props = Props> {
	type: string;
	key: string;
	title?: string | null;
	props: P;
	source: string;
	/** Merge into existing props instead of replacing them. */
	merge?: boolean;
}

export interface ObservationInput {
	metric: string;
	/** ISO instant. For a value that belongs to a whole day, use local noon of that day. */
	at: string;
	value?: number | null;
	unit?: string | null;
	text?: string | null;
	entityId?: string | null;
	source: string;
	rawId?: number | null;
	meta?: Props | null;
}

export interface Observation {
	id: number;
	metric: string;
	at: string;
	day: string;
	value: number | null;
	unit: string | null;
	text: string | null;
	entityId: string | null;
	source: string;
	meta: Props | null;
}

export type Agg = "sum" | "avg" | "max" | "min" | "last" | "count";

interface EntityRow {
	id: string;
	type: string;
	key: string;
	title: string | null;
	props: string;
	source: string;
	created_at: string;
	updated_at: string;
}

interface ObservationRow {
	id: number;
	metric: string;
	at: string;
	day: string;
	value: number | null;
	unit: string | null;
	text: string | null;
	entity_id: string | null;
	source: string;
	meta: string | null;
}

function toEntity<P extends Props>(r: EntityRow): Entity<P> {
	return {
		id: r.id,
		type: r.type,
		key: r.key,
		title: r.title,
		props: json<P>(r.props, {} as P),
		source: r.source,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
	};
}

function toObservation(r: ObservationRow): Observation {
	return {
		id: r.id,
		metric: r.metric,
		at: r.at,
		day: r.day,
		value: r.value,
		unit: r.unit,
		text: r.text,
		entityId: r.entity_id,
		source: r.source,
		meta: r.meta ? json<Props>(r.meta, {}) : null,
	};
}

export const entityId = (type: string, key: string) => `${type}:${key}`;

export class Ontology {
	readonly db: Db;
	readonly tz: string;

	constructor(db: Db, tz: string) {
		this.db = db;
		this.tz = tz;
	}

	upsert<P extends Props>(input: EntityInput<P>): Entity<P> {
		const id = entityId(input.type, input.key);
		const now = nowIso();
		return tx(this.db, () => {
			const existing = this.get<P>(id);
			const props = input.merge && existing ? { ...existing.props, ...input.props } : input.props;
			const title = input.title === undefined ? (existing?.title ?? null) : input.title;
			run(
				this.db,
				`INSERT INTO entity (id, type, key, title, props, source, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET title = excluded.title, props = excluded.props,
				 source = excluded.source, updated_at = excluded.updated_at`,
				id,
				input.type,
				input.key,
				title,
				JSON.stringify(props),
				input.source,
				now,
				now,
			);
			const saved = this.get<P>(id);
			if (!saved) throw new Error(`entity ${id} missing after upsert`);
			return saved;
		});
	}

	get<P extends Props = Props>(id: string): Entity<P> | undefined {
		const r = one<EntityRow>(this.db, "SELECT * FROM entity WHERE id = ?", id);
		return r ? toEntity<P>(r) : undefined;
	}

	/**
	 * Lists entities of a type. `where` filters on props with JSON paths, e.g.
	 * `{ "$.category": "Groceries" }`; `orderBy` is a JSON path or a column name.
	 */
	list<P extends Props = Props>(
		type: string,
		opts: {
			where?: Record<string, Param>;
			orderBy?: string;
			desc?: boolean;
			limit?: number;
			since?: { path: string; value: string };
		} = {},
	): Entity<P>[] {
		const clauses = ["type = ?"];
		const params: Param[] = [type];
		for (const [path, value] of Object.entries(opts.where ?? {})) {
			clauses.push("json_extract(props, ?) IS ?");
			params.push(path, value);
		}
		if (opts.since) {
			clauses.push("json_extract(props, ?) >= ?");
			params.push(opts.since.path, opts.since.value);
		}
		const order = opts.orderBy
			? opts.orderBy.startsWith("$")
				? "json_extract(props, ?)"
				: safeColumn(opts.orderBy)
			: "updated_at";
		if (opts.orderBy?.startsWith("$")) params.push(opts.orderBy);
		const sql = `SELECT * FROM entity WHERE ${clauses.join(" AND ")} ORDER BY ${order} ${
			opts.desc === false ? "ASC" : "DESC"
		}${opts.limit ? ` LIMIT ${Math.floor(opts.limit)}` : ""}`;
		return all<EntityRow>(this.db, sql, ...params).map((r) => toEntity<P>(r));
	}

	remove(id: string): void {
		tx(this.db, () => {
			run(this.db, "DELETE FROM link WHERE src = ? OR dst = ?", id, id);
			run(this.db, "DELETE FROM observation WHERE entity_id = ?", id);
			run(this.db, "DELETE FROM entity WHERE id = ?", id);
		});
	}

	link(src: string, rel: string, dst: string): void {
		run(
			this.db,
			"INSERT OR IGNORE INTO link (src, rel, dst, created_at) VALUES (?, ?, ?, ?)",
			src,
			rel,
			dst,
			nowIso(),
		);
	}

	links(id: string): { src: string; rel: string; dst: string }[] {
		return all(this.db, "SELECT src, rel, dst FROM link WHERE src = ? OR dst = ?", id, id);
	}

	/** Records one dated value. The same metric, instant, source, and entity overwrite each other. */
	observe(o: ObservationInput): void {
		run(
			this.db,
			`INSERT INTO observation (metric, at, day, value, unit, text, entity_id, source, raw_id, meta)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (metric, at, source, COALESCE(entity_id, '')) DO UPDATE SET value = excluded.value,
			 unit = excluded.unit, text = excluded.text, raw_id = excluded.raw_id, meta = excluded.meta`,
			o.metric,
			o.at,
			localDay(o.at, this.tz),
			o.value ?? null,
			o.unit ?? null,
			o.text ?? null,
			o.entityId ?? null,
			o.source,
			o.rawId ?? null,
			o.meta ? JSON.stringify(o.meta) : null,
		);
	}

	series(
		metric: string,
		opts: { from?: string; to?: string; entityId?: string; limit?: number } = {},
	): Observation[] {
		const clauses = ["metric = ?"];
		const params: Param[] = [metric];
		if (opts.from) {
			clauses.push("day >= ?");
			params.push(opts.from);
		}
		if (opts.to) {
			clauses.push("day <= ?");
			params.push(opts.to);
		}
		if (opts.entityId) {
			clauses.push("entity_id = ?");
			params.push(opts.entityId);
		}
		return all<ObservationRow>(
			this.db,
			`SELECT * FROM observation WHERE ${clauses.join(" AND ")} ORDER BY at${
				opts.limit ? ` DESC LIMIT ${Math.floor(opts.limit)}` : ""
			}`,
			...params,
		).map(toObservation);
	}

	latest(metric: string, entityId?: string): Observation | undefined {
		const r = one<ObservationRow>(
			this.db,
			`SELECT * FROM observation WHERE metric = ?${entityId ? " AND entity_id = ?" : ""} ORDER BY at DESC LIMIT 1`,
			...(entityId ? [metric, entityId] : [metric]),
		);
		return r ? toObservation(r) : undefined;
	}

	/** One value per local day. `last` takes the latest value of each day. */
	daily(metric: string, agg: Agg, from: string, to: string): { day: string; value: number }[] {
		if (agg === "last") {
			return all(
				this.db,
				`SELECT o.day, o.value FROM observation o
				 JOIN (SELECT day, MAX(at) at FROM observation WHERE metric = ? AND day BETWEEN ? AND ? AND value IS NOT NULL GROUP BY day) l
				 ON o.day = l.day AND o.at = l.at WHERE o.metric = ? ORDER BY o.day`,
				metric,
				from,
				to,
				metric,
			);
		}
		const fn = { sum: "SUM", avg: "AVG", max: "MAX", min: "MIN", count: "COUNT" }[agg];
		return all(
			this.db,
			`SELECT day, ${fn}(value) value FROM observation WHERE metric = ? AND day BETWEEN ? AND ?
			 AND value IS NOT NULL GROUP BY day ORDER BY day`,
			metric,
			from,
			to,
		);
	}

	/** Every metric name with its count and date range: what the system knows. */
	metrics(prefix = ""): { metric: string; n: number; first: string; last: string; unit: string }[] {
		return all(
			this.db,
			`SELECT metric, COUNT(*) n, MIN(day) first, MAX(day) last, MAX(unit) unit FROM observation
			 WHERE metric LIKE ? GROUP BY metric ORDER BY metric`,
			`${prefix}%`,
		);
	}

	deleteBySource(source: string): void {
		tx(this.db, () => {
			run(this.db, "DELETE FROM observation WHERE source = ?", source);
			run(
				this.db,
				"DELETE FROM link WHERE src IN (SELECT id FROM entity WHERE source = ?) OR dst IN (SELECT id FROM entity WHERE source = ?)",
				source,
				source,
			);
			run(this.db, "DELETE FROM entity WHERE source = ?", source);
		});
	}
}

function safeColumn(name: string): string {
	if (!["updated_at", "created_at", "title", "key"].includes(name))
		throw new Error(`cannot order by ${name}`);
	return name;
}

/** Local noon of a day, as an ISO instant, for values that belong to a whole day. */
export function noonOf(day: string, tz: string): string {
	const probe = new Date(`${day}T12:00:00Z`);
	// The zone's offset at that moment, to the minute: local wall time read back as if it were UTC.
	const p = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		})
			.formatToParts(probe)
			.map((x) => [x.type, x.value]),
	);
	const wall = Date.UTC(
		Number(p.year),
		Number(p.month) - 1,
		Number(p.day),
		Number(p.hour),
		Number(p.minute),
	);
	return new Date(probe.getTime() - (wall - probe.getTime())).toISOString();
}
