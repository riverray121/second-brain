import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { all, type Db, json, one, type Param, run } from "./db.ts";
import { nowIso } from "./time.ts";

/**
 * The vault keeps every file the owner gives the system, once, addressed by its SHA-256, and a
 * `document` row describing it. Files are never edited or deleted by the system.
 */

export type DocStatus = "pending" | "understood" | "failed" | "skipped" | "locked";

export interface Doc {
	id: string;
	sha256: string;
	filename: string;
	mime: string;
	size: number;
	/** Absolute path of the stored file. */
	path: string;
	status: DocStatus;
	kind: string | null;
	domain: string | null;
	title: string | null;
	docDate: string | null;
	summary: string | null;
	text: string | null;
	data: unknown;
	tags: string[];
	note: string | null;
	origin: string;
	error: string | null;
	attempts: number;
	createdAt: string;
}

interface DocRow {
	id: string;
	sha256: string;
	filename: string;
	mime: string;
	size: number;
	path: string;
	status: DocStatus;
	kind: string | null;
	domain: string | null;
	title: string | null;
	doc_date: string | null;
	summary: string | null;
	text: string | null;
	data: string | null;
	tags: string | null;
	note: string | null;
	origin: string;
	error: string | null;
	attempts: number;
	created_at: string;
}

const MIME: Record<string, string> = {
	".pdf": "application/pdf",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".heic": "image/heic",
	".webp": "image/webp",
	".gif": "image/gif",
	".csv": "text/csv",
	".txt": "text/plain",
	".md": "text/markdown",
	".json": "application/json",
	".xml": "application/xml",
	".zip": "application/zip",
	".ofx": "application/x-ofx",
	".qfx": "application/x-ofx",
	".qif": "application/qif",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".xls": "application/vnd.ms-excel",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".fit": "application/vnd.ant.fit",
	".gpx": "application/gpx+xml",
	".eml": "message/rfc822",
};

export function mimeOf(filename: string): string {
	return MIME[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

function toDoc(r: DocRow): Doc {
	return {
		id: r.id,
		sha256: r.sha256,
		filename: r.filename,
		mime: r.mime,
		size: r.size,
		path: r.path,
		status: r.status,
		kind: r.kind,
		domain: r.domain,
		title: r.title,
		docDate: r.doc_date,
		summary: r.summary,
		text: r.text,
		data: r.data ? JSON.parse(r.data) : null,
		tags: json<string[]>(r.tags, []),
		note: r.note,
		origin: r.origin,
		error: r.error,
		attempts: r.attempts,
		createdAt: r.created_at,
	};
}

export class Vault {
	readonly dir: string;

	readonly db: Db;

	constructor(db: Db, dataDir: string) {
		this.db = db;
		this.dir = join(dataDir, "vault");
		mkdirSync(this.dir, { recursive: true });
	}

	/** Stores a file. A file already in the vault returns its existing document. */
	add(
		srcPath: string,
		opts: { origin: string; note?: string | null; filename?: string },
	): { doc: Doc; isNew: boolean } {
		const bytes = readFileSync(srcPath);
		const sha = createHash("sha256").update(bytes).digest("hex");
		const existing = this.bySha(sha);
		if (existing) return { doc: existing, isNew: false };
		const filename = opts.filename ?? basename(srcPath);
		const ext = extname(filename).toLowerCase();
		const dir = join(this.dir, sha.slice(0, 2));
		mkdirSync(dir, { recursive: true });
		const path = join(dir, `${sha}${ext}`);
		if (!existsSync(path)) copyFileSync(srcPath, path);
		if (statSync(path).size !== bytes.length) throw new Error(`vault copy of ${filename} is short`);
		const id = `D${randomUUID().slice(0, 8)}`;
		const now = nowIso();
		run(
			this.db,
			`INSERT INTO document (id, sha256, filename, mime, size, path, status, note, origin, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
			id,
			sha,
			filename,
			mimeOf(filename),
			bytes.length,
			path,
			opts.note ?? null,
			opts.origin,
			now,
			now,
		);
		const doc = this.get(id);
		if (!doc) throw new Error(`document ${id} missing after insert`);
		return { doc, isNew: true };
	}

	get(id: string): Doc | undefined {
		const r = one<DocRow>(this.db, "SELECT * FROM document WHERE id = ?", id);
		return r ? toDoc(r) : undefined;
	}

	bySha(sha: string): Doc | undefined {
		const r = one<DocRow>(this.db, "SELECT * FROM document WHERE sha256 = ?", sha);
		return r ? toDoc(r) : undefined;
	}

	update(
		id: string,
		patch: Partial<{
			status: DocStatus;
			kind: string | null;
			domain: string | null;
			title: string | null;
			docDate: string | null;
			summary: string | null;
			text: string | null;
			data: unknown;
			tags: string[];
			note: string | null;
			error: string | null;
			attempts: number;
		}>,
	): void {
		const cols: Record<string, string> = {
			status: "status",
			kind: "kind",
			domain: "domain",
			title: "title",
			docDate: "doc_date",
			summary: "summary",
			text: "text",
			data: "data",
			tags: "tags",
			note: "note",
			error: "error",
			attempts: "attempts",
		};
		const sets: string[] = [];
		const params: Param[] = [];
		for (const [k, v] of Object.entries(patch)) {
			const col = cols[k];
			if (!col) continue;
			sets.push(`${col} = ?`);
			params.push(
				k === "data" || k === "tags" ? (v == null ? null : JSON.stringify(v)) : (v as Param),
			);
		}
		if (sets.length === 0) return;
		run(
			this.db,
			`UPDATE document SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`,
			...params,
			nowIso(),
			id,
		);
	}

	pending(limit: number): Doc[] {
		return all<DocRow>(
			this.db,
			"SELECT * FROM document WHERE status = 'pending' ORDER BY created_at LIMIT ?",
			limit,
		).map(toDoc);
	}

	list(
		opts: {
			kind?: string;
			domain?: string;
			status?: DocStatus;
			limit?: number;
			offset?: number;
		} = {},
	): Doc[] {
		const clauses: string[] = [];
		const params: Param[] = [];
		for (const [col, v] of [
			["kind", opts.kind],
			["domain", opts.domain],
			["status", opts.status],
		] as const) {
			if (v) {
				clauses.push(`${col} = ?`);
				params.push(v);
			}
		}
		return all<DocRow>(
			this.db,
			`SELECT * FROM document ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
			 ORDER BY COALESCE(doc_date, substr(created_at, 1, 10)) DESC, created_at DESC LIMIT ? OFFSET ?`,
			...params,
			opts.limit ?? 50,
			opts.offset ?? 0,
		).map(toDoc);
	}

	/** Full-text search over titles, summaries, extracted text, and notes. */
	search(query: string, limit = 20): Doc[] {
		const terms = query
			.split(/\s+/)
			.map((t) => t.replace(/["*^():]/g, ""))
			.filter(Boolean)
			.map((t) => `"${t}"*`)
			.join(" ");
		if (!terms) return [];
		return all<DocRow>(
			this.db,
			`SELECT d.* FROM document_fts f JOIN document d ON d.rowid = f.rowid
			 WHERE document_fts MATCH ? ORDER BY rank LIMIT ?`,
			terms,
			limit,
		).map(toDoc);
	}
}
