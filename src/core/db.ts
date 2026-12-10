import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export type Db = DatabaseSync;
export type Param = SQLInputValue;
export type Row = Record<string, unknown>;

export interface Migration {
	/** Unique across the system: `core.001`, `finance.001`. Never renamed once applied. */
	id: string;
	sql: string;
}

export function openDb(path: string): Db {
	const db = new DatabaseSync(path);
	db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
	return db;
}

export function migrate(db: Db, migrations: Migration[]): string[] {
	db.exec("CREATE TABLE IF NOT EXISTS migration (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
	const done = new Set(
		(db.prepare("SELECT id FROM migration").all() as { id: string }[]).map((r) => r.id),
	);
	const applied: string[] = [];
	for (const m of migrations) {
		if (done.has(m.id)) continue;
		tx(db, () => {
			db.exec(m.sql);
			db.prepare("INSERT INTO migration (id, applied_at) VALUES (?, ?)").run(
				m.id,
				new Date().toISOString(),
			);
		});
		applied.push(m.id);
	}
	return applied;
}

export function tx<T>(db: Db, fn: () => T): T {
	if (db.isTransaction) return fn();
	db.exec("BEGIN IMMEDIATE");
	try {
		const out = fn();
		db.exec("COMMIT");
		return out;
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
}

export function all<T = Row>(db: Db, sql: string, ...params: Param[]): T[] {
	// node:sqlite rows have a null prototype; plain objects compare and serialize like any other.
	return db
		.prepare(sql)
		.all(...params)
		.map((r) => ({ ...r })) as T[];
}

export function one<T = Row>(db: Db, sql: string, ...params: Param[]): T | undefined {
	const r = db.prepare(sql).get(...params);
	return r ? ({ ...r } as T) : undefined;
}

export function run(db: Db, sql: string, ...params: Param[]): { changes: number; id: number } {
	const r = db.prepare(sql).run(...params);
	return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
}

export function json<T>(value: unknown, fallback: T): T {
	if (typeof value !== "string" || value === "") return fallback;
	return JSON.parse(value) as T;
}
