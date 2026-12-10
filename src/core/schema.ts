import type { Migration } from "./db.ts";

/**
 * The core schema is generic on purpose: modules describe their world as entities, links, and
 * observations, so a module can be rewritten or replaced without a schema change, and its derived
 * rows can be rebuilt from `raw`.
 */
export const coreMigrations: Migration[] = [
	{
		id: "core.001",
		sql: `
CREATE TABLE raw (
	id INTEGER PRIMARY KEY,
	source TEXT NOT NULL,
	kind TEXT NOT NULL,
	external_id TEXT NOT NULL,
	payload TEXT NOT NULL,
	fetched_at TEXT NOT NULL,
	UNIQUE (source, kind, external_id)
);

CREATE TABLE entity (
	id TEXT PRIMARY KEY,
	type TEXT NOT NULL,
	key TEXT NOT NULL,
	title TEXT,
	props TEXT NOT NULL DEFAULT '{}',
	source TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	UNIQUE (type, key)
);
CREATE INDEX entity_type ON entity (type, updated_at);

CREATE TABLE link (
	src TEXT NOT NULL,
	rel TEXT NOT NULL,
	dst TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (src, rel, dst)
);
CREATE INDEX link_dst ON link (dst, rel);

CREATE TABLE observation (
	id INTEGER PRIMARY KEY,
	metric TEXT NOT NULL,
	at TEXT NOT NULL,
	day TEXT NOT NULL,
	value REAL,
	unit TEXT,
	text TEXT,
	entity_id TEXT,
	source TEXT NOT NULL,
	raw_id INTEGER,
	meta TEXT,
	UNIQUE (metric, at, source)
);
CREATE INDEX observation_metric_day ON observation (metric, day);
CREATE INDEX observation_entity ON observation (entity_id);

CREATE TABLE document (
	id TEXT PRIMARY KEY,
	sha256 TEXT NOT NULL UNIQUE,
	filename TEXT NOT NULL,
	mime TEXT NOT NULL,
	size INTEGER NOT NULL,
	path TEXT NOT NULL,
	status TEXT NOT NULL,
	kind TEXT,
	domain TEXT,
	title TEXT,
	doc_date TEXT,
	summary TEXT,
	text TEXT,
	data TEXT,
	tags TEXT,
	note TEXT,
	origin TEXT NOT NULL,
	error TEXT,
	attempts INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX document_status ON document (status);
CREATE INDEX document_kind ON document (kind, doc_date);

CREATE VIRTUAL TABLE document_fts USING fts5(title, summary, text, note, content='document', content_rowid='rowid');
CREATE TRIGGER document_ai AFTER INSERT ON document BEGIN
	INSERT INTO document_fts (rowid, title, summary, text, note) VALUES (new.rowid, new.title, new.summary, new.text, new.note);
END;
CREATE TRIGGER document_ad AFTER DELETE ON document BEGIN
	INSERT INTO document_fts (document_fts, rowid, title, summary, text, note) VALUES ('delete', old.rowid, old.title, old.summary, old.text, old.note);
END;
CREATE TRIGGER document_au AFTER UPDATE ON document BEGIN
	INSERT INTO document_fts (document_fts, rowid, title, summary, text, note) VALUES ('delete', old.rowid, old.title, old.summary, old.text, old.note);
	INSERT INTO document_fts (rowid, title, summary, text, note) VALUES (new.rowid, new.title, new.summary, new.text, new.note);
END;

CREATE TABLE insight (
	id INTEGER PRIMARY KEY,
	key TEXT NOT NULL UNIQUE,
	module TEXT NOT NULL,
	level TEXT NOT NULL,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	evidence TEXT,
	suggestions TEXT,
	status TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	delivered_at TEXT,
	expires_at TEXT
);
CREATE INDEX insight_status ON insight (status, level);

CREATE TABLE action (
	id INTEGER PRIMARY KEY,
	adapter TEXT NOT NULL,
	title TEXT NOT NULL,
	params TEXT NOT NULL,
	status TEXT NOT NULL,
	origin TEXT NOT NULL,
	result TEXT,
	error TEXT,
	parent_id INTEGER,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX action_status ON action (status);

CREATE TABLE job_run (
	id INTEGER PRIMARY KEY,
	job TEXT NOT NULL,
	started_at TEXT NOT NULL,
	finished_at TEXT,
	status TEXT NOT NULL,
	summary TEXT,
	error TEXT
);
CREATE INDEX job_run_job ON job_run (job, started_at);

CREATE TABLE notification (
	id INTEGER PRIMARY KEY,
	sent_at TEXT NOT NULL,
	channel TEXT NOT NULL,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	url TEXT,
	error TEXT
);

CREATE TABLE conversation (
	id INTEGER PRIMARY KEY,
	role TEXT NOT NULL,
	text TEXT NOT NULL,
	status TEXT NOT NULL,
	origin TEXT NOT NULL,
	attachments TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE kv (
	k TEXT PRIMARY KEY,
	v TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
`,
	},
	{
		// Two entities may report the same metric at the same instant from one source (two accounts'
		// balances in one sync), so the entity is part of an observation's identity.
		id: "core.002",
		sql: `
CREATE TABLE observation_next (
	id INTEGER PRIMARY KEY,
	metric TEXT NOT NULL,
	at TEXT NOT NULL,
	day TEXT NOT NULL,
	value REAL,
	unit TEXT,
	text TEXT,
	entity_id TEXT,
	source TEXT NOT NULL,
	raw_id INTEGER,
	meta TEXT
);
INSERT INTO observation_next SELECT id, metric, at, day, value, unit, text, entity_id, source, raw_id, meta FROM observation;
DROP TABLE observation;
ALTER TABLE observation_next RENAME TO observation;
CREATE UNIQUE INDEX observation_key ON observation (metric, at, source, COALESCE(entity_id, ''));
CREATE INDEX observation_metric_day ON observation (metric, day);
CREATE INDEX observation_entity ON observation (entity_id);
`,
	},
];
