import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, rename, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { Ctx } from "./context.ts";
import { secret } from "./env.ts";
import { isUsageLimit } from "./llm.ts";
import { errorMessage, log } from "./log.ts";
import type { Extractor, FileHandler } from "./module.ts";
import type { Doc } from "./vault.ts";

const exec = promisify(execFile);

/** A PDF no known password opens. */
class LockedError extends Error {}

/**
 * Intake turns any file into knowledge:
 *   file -> vault (once, by hash) -> a module's deterministic handler, or
 *   -> text extraction -> classification into a registered kind -> that kind's extractor -> ontology.
 *
 * Files arrive from the web app, the iCloud Inbox folder, MCP (`ingest_file`), and Hermes.
 */

const TEXT_LIMIT = 200_000;
const MAX_ATTEMPTS = 3;
const TEXT_EXT = new Set([
	".txt",
	".md",
	".csv",
	".json",
	".ofx",
	".qfx",
	".qif",
	".xml",
	".eml",
	".gpx",
]);

export class Intake {
	private running: Promise<number> | null = null;

	readonly ctx: Ctx;
	readonly handlers: () => FileHandler[];
	readonly extractors: () => Extractor[];

	constructor(ctx: Ctx, handlers: () => FileHandler[], extractors: () => Extractor[]) {
		this.ctx = ctx;
		this.handlers = handlers;
		this.extractors = extractors;
	}

	/** Stores a file and queues it to be understood. */
	add(path: string, opts: { origin: string; note?: string | null; filename?: string }): Doc {
		const { doc, isNew } = this.ctx.vault.add(path, opts);
		if (!isNew && opts.note && !doc.note) this.ctx.vault.update(doc.id, { note: opts.note });
		if (isNew) void this.drain();
		return doc;
	}

	/** Re-reads a document from the start, e.g. after a new extractor exists. */
	retry(id: string): void {
		this.ctx.vault.update(id, { status: "pending", error: null, attempts: 0 });
		void this.drain();
	}

	/**
	 * Reads every pending document. A call while a drain is running joins it: that drain keeps
	 * taking pending documents until none are left, so the caller's document is read before it ends.
	 */
	drain(): Promise<number> {
		this.running ??= this.drainAll().finally(() => {
			this.running = null;
		});
		return this.running;
	}

	private async drainAll(): Promise<number> {
		let n = 0;
		for (;;) {
			const batch = this.ctx.vault.pending(4);
			if (batch.length === 0) return n;
			const outcomes = await Promise.all(batch.map((d) => this.understand(d)));
			n += batch.length;
			if (outcomes.includes("limited")) return n;
		}
	}

	/** "limited" means the model's usage window is closed; the document stays pending. */
	private async understand(doc: Doc): Promise<"ok" | "failed" | "limited"> {
		const { vault } = this.ctx;
		vault.update(doc.id, { attempts: doc.attempts + 1 });
		try {
			const handler = this.handlers().find((h) => h.match(doc));
			if (handler) {
				const r = await handler.handle(doc);
				vault.update(doc.id, {
					status: "understood",
					kind: r.kind,
					domain: r.domain,
					title: r.title,
					summary: r.summary,
					docDate: r.docDate ?? null,
					error: null,
				});
				log.info("document imported", { id: doc.id, handler: handler.id, summary: r.summary });
				return "ok";
			}
			const text = await this.extractText(doc);
			if (text) vault.update(doc.id, { text });
			const extractors = this.extractors();
			const c = await this.classify(doc, text, extractors);
			vault.update(doc.id, {
				kind: c.kind,
				domain: c.domain,
				title: c.title,
				docDate: c.docDate,
				summary: c.summary,
				tags: c.tags,
				...(text ? {} : { text: c.transcription || null }),
			});
			const extractor = extractors.find((e) => e.kind === c.kind);
			if (!extractor) {
				vault.update(doc.id, { status: "understood", error: null });
				return "ok";
			}
			const fresh = vault.get(doc.id) as Doc;
			const data = await this.ctx.llm.json({
				name: `extract-${extractor.kind}`,
				system: `${EXTRACT_SYSTEM}\n\n${extractor.prompt}`,
				prompt: docPrompt(fresh, text),
				schema: extractor.schema,
				files: text ? undefined : [await this.readablePath(fresh)],
			});
			const summary = await extractor.apply(fresh, data);
			vault.update(doc.id, {
				status: "understood",
				data,
				summary: summary || c.summary,
				error: null,
			});
			log.info("document understood", { id: doc.id, kind: c.kind, summary });
			return "ok";
		} catch (err) {
			const message = errorMessage(err);
			if (isUsageLimit(err)) {
				vault.update(doc.id, { attempts: doc.attempts, error: message });
				return "limited";
			}
			if (err instanceof LockedError) {
				// Retrying cannot help until a password is added; one finding covers every locked file.
				vault.update(doc.id, { status: "locked", error: message });
				this.raiseLocked();
				return "failed";
			}
			const failed = doc.attempts + 1 >= MAX_ATTEMPTS;
			vault.update(doc.id, { status: failed ? "failed" : "pending", error: message });
			log.error("document failed", { id: doc.id, error: message });
			if (failed) {
				this.ctx.insights.raise({
					key: `core.document-failed.${doc.id}`,
					module: "core",
					level: "info",
					title: `Could not read ${doc.filename}`,
					body: message.slice(0, 400),
					suggestions: [{ label: "Open document", href: `/vault/${doc.id}` }],
				});
			}
			return "failed";
		}
	}

	private async classify(doc: Doc, text: string | null, extractors: Extractor[]) {
		const kinds = extractors.map((e) => `- ${e.kind} (${e.domain}): ${e.description}`).join("\n");
		const schema = z.object({
			kind: z.enum(["other", ...extractors.map((e) => e.kind)] as [string, ...string[]]),
			domain: z
				.string()
				.describe("health, finance, tax, admin, journal, home, work, travel, or other"),
			title: z.string().describe("Short human title, e.g. 'Chase statement, Nov 2026'"),
			docDate: z
				.string()
				.nullable()
				.describe("The date the document is about or was issued, YYYY-MM-DD, or null"),
			summary: z.string().describe("One or two plain sentences: what it is and what matters in it"),
			tags: z.array(z.string()).max(8),
			transcription: z
				.string()
				.describe("For images and scans: the readable text in it, else an empty string"),
		});
		return this.ctx.llm.json({
			name: "classify-document",
			system: `${CLASSIFY_SYSTEM}\n\nKinds:\n${kinds}\n- other: anything else`,
			prompt: docPrompt(doc, text?.slice(0, 8000) ?? null),
			schema,
			files: text ? undefined : [await this.readablePath(doc)],
			effort: "low",
		});
	}

	/** Plain text of a document when it has one: PDFs through pdftotext, text formats as is. */
	private async extractText(doc: Doc): Promise<string | null> {
		const ext = extname(doc.filename).toLowerCase();
		if (TEXT_EXT.has(ext)) return readFileSync(doc.path, "utf8").slice(0, TEXT_LIMIT);
		if (ext !== ".pdf") return null;
		const passwords = ["", ...(secret("PDF_PASSWORDS")?.split(",") ?? [])];
		for (const pw of passwords) {
			try {
				const args = [...(pw ? ["-upw", pw] : []), "-layout", doc.path, "-"];
				const { stdout } = await exec("pdftotext", args, { maxBuffer: 64 * 1024 * 1024 });
				const text = stdout.trim();
				// A scanned PDF has no text layer; the model reads the pages instead.
				return text.length > 40 ? text.slice(0, TEXT_LIMIT) : null;
			} catch (err) {
				if (!/password|Incorrect/i.test(errorMessage(err))) throw err;
			}
		}
		throw new LockedError(
			`${doc.filename} is password-protected; add its password to PDF_PASSWORDS in .env (comma-separated)`,
		);
	}

	private raiseLocked(): void {
		const locked = this.ctx.vault.list({ status: "locked", limit: 500 });
		this.ctx.insights.raise({
			key: "core.documents-locked",
			module: "core",
			level: "digest",
			title: `${locked.length} password-protected document${locked.length === 1 ? "" : "s"} waiting`,
			body: "Bank statements and tax certificates are often locked with an ID number or birth date. Add the passwords to PDF_PASSWORDS in .env (comma-separated); they are read on their own within five minutes.",
			evidence: [...new Set(locked.map((d) => d.filename))].slice(0, 8),
			suggestions: [{ label: "Locked documents", href: "/vault" }],
		});
	}

	/**
	 * Re-reads locked documents when PDF_PASSWORDS changes. Returns how many were queued; the finding
	 * resolves once none are left locked.
	 */
	retryLocked(): number {
		const current = secret("PDF_PASSWORDS") ?? "";
		const seen = this.ctx.kv.get<string>("intake.pdfPasswords", "");
		const locked = this.ctx.vault.list({ status: "locked", limit: 500 });
		if (locked.length === 0) {
			this.ctx.insights.resolve("core.documents-locked");
			return 0;
		}
		if (current === seen) {
			this.raiseLocked();
			return 0;
		}
		this.ctx.kv.set("intake.pdfPasswords", current);
		for (const d of locked)
			this.ctx.vault.update(d.id, { status: "pending", error: null, attempts: 0 });
		void this.drain();
		return locked.length;
	}

	/** A path the model can read: HEIC images are converted to JPEG once. */
	private async readablePath(doc: Doc): Promise<string> {
		if (extname(doc.filename).toLowerCase() !== ".heic") return doc.path;
		const dir = join(this.ctx.cfg.paths.data, "cache", "jpeg");
		mkdirSync(dir, { recursive: true });
		const out = join(dir, `${doc.sha256}.jpg`);
		if (!existsSync(out))
			await exec("sips", ["-s", "format", "jpeg", "-Z", "2048", doc.path, "--out", out]);
		return out;
	}

	/**
	 * Takes every settled file in the iCloud Inbox folder into the vault, then moves it to the
	 * Archive folder by month, so the Inbox shows only what is still on its way in.
	 */
	async scanInbox(): Promise<string | undefined> {
		const { inbox, archive } = this.ctx.cfg.paths;
		// Async on purpose: the first access to iCloud Drive waits on a macOS privacy prompt, and a
		// synchronous call there would freeze the whole worker until someone answers it.
		await mkdir(inbox, { recursive: true });
		let taken = 0;
		for (const name of await readdir(inbox)) {
			const path = join(inbox, name);
			if (name.startsWith(".") && name.endsWith(".icloud")) {
				// An iCloud placeholder: ask for the real file; it is taken on a later scan.
				await exec("brctl", ["download", path]).catch((err) =>
					log.warn("icloud download failed", { path, error: errorMessage(err) }),
				);
				continue;
			}
			if (name.startsWith(".")) continue;
			const st = await stat(path);
			if (!st.isFile() || Date.now() - st.mtimeMs < 10_000) continue;
			this.add(path, { origin: "inbox" });
			const month = new Date().toISOString().slice(0, 7);
			const dest = join(archive, month);
			await mkdir(dest, { recursive: true });
			await rename(path, uniquePath(dest, name));
			taken++;
		}
		return taken ? `took ${taken} file(s) from the Inbox` : undefined;
	}
}

function uniquePath(dir: string, name: string): string {
	let p = join(dir, name);
	const ext = extname(name);
	for (let i = 2; existsSync(p); i++)
		p = join(dir, `${name.slice(0, name.length - ext.length)} ${i}${ext}`);
	return p;
}

function docPrompt(doc: Doc, text: string | null): string {
	return [
		`Filename: ${doc.filename}`,
		`Received: ${doc.createdAt} via ${doc.origin}`,
		doc.note ? `Owner's note: ${doc.note}` : null,
		doc.kind ? `Kind: ${doc.kind}` : null,
		text ? `\nDocument text:\n${text}` : null,
	]
		.filter(Boolean)
		.join("\n");
}

const CLASSIFY_SYSTEM = `You file documents for one person's private life archive. Read the document and say what it is.
Pick the single best kind from the list. The owner's note, when present, is the strongest signal (a photo with the note "lunch" is a meal).
Dates are YYYY-MM-DD. Never invent facts that are not in the document.`;

const EXTRACT_SYSTEM = `You extract structured data from one document in a person's private life archive.
Copy values exactly as printed: numbers, units, names, dates (as YYYY-MM-DD). Use null for anything the document does not state.
Never invent or estimate a value unless the instructions below ask for an estimate.`;
