import { timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { heal } from "../../core/heal.ts";
import type { Kernel } from "../../core/kernel.ts";
import { addFact, getMe, Me, updateMe } from "../../core/me.ts";
import { tool } from "../../core/tool.ts";
import { overview } from "../overview.ts";

export const MCP_INSTRUCTIONS = `Second Brain: the owner's digital twin, a private, always-current model of their life (health, money, documents, journal, actions). Treat it as the source of truth about the owner, and keep it current: whatever the owner tells you about themselves belongs in it.
Start with \`overview\` for the current state of everything. Data model: entities (\`<type>:<key>\`), links, and dated observations (metric names like \`sleep.asleep\`, \`body.weight\`, \`lab.ldl\`); every file the owner gave is a document in the vault.
- To answer a question: \`overview\`, then module tools, \`series\`, \`entities\`, \`search_documents\`, or read-only \`sql\`.
- To store something the owner sends: \`ingest_file\` for a file (photo, PDF, export), \`ingest_text\` for pasted text, \`log\` for one measurement, \`remember\` for a fact about the owner.
- To do something in the world: \`action_catalog\`, then \`propose_action\`. Actions that spend money or message people wait for the owner, who approves them with one tap in the app (a push links there); no tool can approve them.
Dates are the owner's local dates. Be brief and concrete; cite the date of every number.`;

function authorized(header: string | null, token: string): boolean {
	const given = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
	const expected = Buffer.from(token);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

export function createMcpServer(k: Kernel): McpServer {
	const server = new McpServer(
		{ name: "second-brain", version: "0.1.0" },
		{ instructions: MCP_INSTRUCTIONS },
	);
	registerCoreTools(server, k);
	for (const m of k.modules) m.tools?.(server, k.ctx);
	return server;
}

/** Stateless streamable HTTP: a fresh server per request, behind the bearer token. */
export function mcpHandler(
	k: Kernel,
	token: string | undefined,
): (req: Request) => Promise<Response> {
	return async (req) => {
		if (!token) return new Response("BRAIN_TOKEN is not set; MCP is disabled", { status: 503 });
		if (!authorized(req.headers.get("authorization"), token))
			return new Response("unauthorized", {
				status: 401,
				headers: { "www-authenticate": "Bearer" },
			});
		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
			enableJsonResponse: true,
		});
		await createMcpServer(k).connect(transport);
		return transport.handleRequest(req);
	};
}

/** One read-only connection per kernel, shared by every request's tools. */
const readOnlyDbs = new WeakMap<Kernel, DatabaseSync>();
function readOnlyDb(k: Kernel): DatabaseSync {
	let db = readOnlyDbs.get(k);
	if (!db) {
		db = new DatabaseSync(join(k.ctx.cfg.paths.data, "brain.sqlite"), { readOnly: true });
		readOnlyDbs.set(k, db);
	}
	return db;
}

const SQL_ROWS = 500;

function registerCoreTools(server: McpServer, k: Kernel): void {
	const { ctx, intake } = k;
	const readOnly = readOnlyDb(k);

	tool(
		server,
		"overview",
		"The owner's whole life right now: every module's state, open findings, and actions waiting. Call this first.",
		{},
		() => overview(k),
	);

	tool(
		server,
		"sql",
		`Read-only SQL over the whole store (SQLite). Tables: entity(id, type, key, title, props JSON, source, created_at, updated_at), link(src, rel, dst), observation(metric, at, day, value, unit, text, entity_id, source, meta JSON), document(id, filename, kind, domain, title, doc_date, summary, text, data JSON, tags, note, status, created_at), insight(key, module, level, title, body, status), action(adapter, title, params, status, result), raw(source, kind, external_id, payload JSON). Use json_extract(props, '$.field'). Returns at most 500 rows.`,
		{ query: z.string() },
		({ query }) => {
			if (!/^\s*(select|with|pragma table_info)/i.test(query))
				throw new Error("only SELECT queries");
			// Rows are pulled one at a time, so an endless or huge query stops at the cap instead of
			// filling memory and blocking the server.
			const rows: unknown[] = [];
			for (const row of readOnly.prepare(query).iterate()) {
				rows.push(row);
				if (rows.length >= SQL_ROWS) break;
			}
			return rows;
		},
	);

	tool(
		server,
		"metrics",
		"Every observation metric the system has, with count, unit, and date range.",
		{ prefix: z.string().optional() },
		({ prefix }) => ctx.onto.metrics(prefix ?? ""),
	);

	tool(
		server,
		"series",
		"Values of one metric over time. With `agg`, one value per day (sum, avg, max, min, last, count).",
		{
			metric: z.string(),
			from: z.string().describe("YYYY-MM-DD"),
			to: z.string().optional().describe("YYYY-MM-DD, default today"),
			agg: z.enum(["sum", "avg", "max", "min", "last", "count"]).optional(),
		},
		({ metric, from, to, agg }) =>
			agg
				? ctx.onto.daily(metric, agg, from, to ?? ctx.today())
				: ctx.onto.series(metric, { from, to: to ?? ctx.today() }).map((o) => ({
						at: o.at,
						day: o.day,
						value: o.value,
						unit: o.unit,
						text: o.text,
						meta: o.meta,
					})),
	);

	tool(
		server,
		"entities",
		'Lists entities of one type, newest first. `where` filters on props by JSON path, e.g. {"$.category": "Dining"}.',
		{
			type: z.string(),
			where: z.record(z.string(), z.union([z.string(), z.number(), z.null()])).optional(),
			limit: z.number().int().max(500).optional(),
		},
		({ type, where, limit }) => ctx.onto.list(type, { where: where ?? {}, limit: limit ?? 50 }),
	);

	tool(
		server,
		"entity",
		"One entity with its links and its latest observations.",
		{ id: z.string() },
		({ id }) => {
			const e = ctx.onto.get(id);
			if (!e) throw new Error(`no entity ${id}`);
			return {
				...e,
				links: ctx.onto.links(id),
				observations: readOnly
					.prepare(
						"SELECT metric, at, value, unit, text FROM observation WHERE entity_id = ? ORDER BY at DESC LIMIT 50",
					)
					.all(id),
			};
		},
	);

	tool(
		server,
		"search_documents",
		"Full-text search over every stored document (titles, summaries, extracted text, notes).",
		{ query: z.string(), limit: z.number().int().max(50).optional() },
		({ query, limit }) => ctx.vault.search(query, limit ?? 15).map(docSummary),
	);

	tool(
		server,
		"documents",
		"Lists stored documents, newest first, optionally by kind or domain (health, finance, tax, admin, journal).",
		{
			kind: z.string().optional(),
			domain: z.string().optional(),
			status: z.enum(["pending", "understood", "failed", "skipped", "locked"]).optional(),
			limit: z.number().int().max(200).optional(),
		},
		(o) => ctx.vault.list({ ...o, limit: o.limit ?? 30 }).map(docSummary),
	);

	tool(
		server,
		"document",
		"One document: what it is, what was extracted from it, its file path (readable with Read), and up to 20k characters of its text.",
		{ id: z.string() },
		({ id }) => {
			const d = ctx.vault.get(id);
			if (!d) throw new Error(`no document ${id}`);
			return { ...d, text: d.text?.slice(0, 20_000) ?? null };
		},
	);

	tool(
		server,
		"ingest_file",
		"Stores a file from this machine (photo, PDF, CSV, health or bank export) and reads it into the right module: a meal photo is logged as a meal, a lab report updates the body model, a statement adds transactions. Pass the owner's words as `note`.",
		{ path: z.string().describe("Absolute path"), note: z.string().optional() },
		async ({ path, note }) => {
			const doc = intake.add(path, { origin: "mcp", note: note ?? null });
			await intake.drain();
			return docSummary(ctx.vault.get(doc.id) ?? doc);
		},
	);

	tool(
		server,
		"ingest_text",
		"Stores pasted text (lab values, a doctor's message, a receipt, notes) as a document and reads it into the right module.",
		{ text: z.string(), title: z.string().optional(), note: z.string().optional() },
		async ({ text, title, note }) => {
			const file = join(
				ctx.cfg.paths.data,
				"cache",
				`${Date.now()}-${(title ?? "note").replace(/[^\w-]+/g, "-").slice(0, 40)}.md`,
			);
			writeFileSync(file, title ? `# ${title}\n\n${text}` : text);
			const doc = intake.add(file, { origin: "mcp", note: note ?? null });
			await intake.drain();
			return docSummary(ctx.vault.get(doc.id) ?? doc);
		},
	);

	tool(
		server,
		"log",
		"Records one measurement the owner reports, e.g. weight 72.4 kg, blood pressure, mood. Use an existing metric name from `metrics` when one fits.",
		{
			metric: z.string(),
			value: z.number().optional(),
			unit: z.string().optional(),
			text: z.string().optional(),
			at: z.string().optional().describe("ISO instant; default now"),
		},
		(o) => {
			const at = o.at ?? new Date().toISOString();
			ctx.onto.observe({
				metric: o.metric,
				at,
				value: o.value ?? null,
				unit: o.unit ?? null,
				text: o.text ?? null,
				source: "owner",
			});
			return { logged: o.metric, at };
		},
	);

	tool(
		server,
		"me",
		"What the system knows about the owner: birth date, height, sex, location, citizenships, goals, and facts.",
		{},
		() => getMe(ctx.onto),
	);

	tool(
		server,
		"update_me",
		"Sets structured facts about the owner (birthDate YYYY-MM-DD, sex, heightCm, location, citizenships, goals).",
		{ patch: Me.partial() },
		({ patch }) => updateMe(ctx.onto, patch),
	);

	tool(
		server,
		"remember",
		"Stores one fact about the owner in plain words, dated today.",
		{ fact: z.string() },
		({ fact }) => {
			addFact(ctx.onto, fact);
			return { remembered: fact };
		},
	);

	tool(
		server,
		"insights",
		"The system's findings about the owner's life, most urgent first.",
		{
			status: z.array(z.enum(["open", "seen", "done", "dismissed", "resolved"])).optional(),
			module: z.string().optional(),
		},
		(o) =>
			ctx.insights.list({
				...(o.status ? { status: o.status } : {}),
				...(o.module ? { module: o.module } : {}),
			}),
	);

	tool(
		server,
		"update_insight",
		"Marks a finding seen, done, or dismissed (dismissed never comes back).",
		{ id: z.number().int(), status: z.enum(["seen", "done", "dismissed"]) },
		({ id, status }) => ctx.insights.setStatus(id, status),
	);

	tool(
		server,
		"action_catalog",
		"Every kind of action the system can take, with its parameters.",
		{},
		() =>
			ctx.actions.catalog().map((a) => ({
				...a,
				params: z.toJSONSchema(ctx.actions.adapter(a.id)?.params ?? z.object({})),
			})),
	);

	tool(
		server,
		"propose_action",
		"Queues an action. Actions that spend money or contact people wait for the owner's approval in the app; others run at once.",
		{ adapter: z.string(), title: z.string(), params: z.record(z.string(), z.unknown()) },
		(o) => ctx.actions.propose({ ...o, origin: "mcp" }),
	);

	tool(
		server,
		"cancel_action",
		"Cancels a proposed or approved action.",
		{ id: z.number().int() },
		({ id }) => ctx.actions.cancel(id),
	);

	tool(
		server,
		"actions",
		"Actions, newest first, optionally by status.",
		{
			status: z
				.array(z.enum(["proposed", "approved", "running", "done", "failed", "cancelled"]))
				.optional(),
		},
		({ status }) => ctx.actions.list(status),
	);

	tool(
		server,
		"system_status",
		"Jobs, connections, documents waiting, and failures: is everything working.",
		{},
		() => ({
			jobs: ctx.scheduler.status(),
			connections: k.modules.flatMap((m) =>
				(m.connections?.(ctx) ?? []).map((c) => ({ module: m.id, ...c })),
			),
			documents: readOnly.prepare("SELECT status, COUNT(*) n FROM document GROUP BY status").all(),
			pushChannels: ctx.notify.readyChannels(),
			raw: ctx.raw.sources(),
		}),
	);

	tool(
		server,
		"run_job",
		"Runs a scheduled job now, e.g. a connector sync.",
		{ id: z.string() },
		async ({ id }) => ({
			job: id,
			summary: (await ctx.scheduler.trigger(id)) ?? "done",
		}),
	);

	tool(
		server,
		"rebuild",
		"Deletes a module's derived data and rederives it from the raw layer and the vault.",
		{ module: z.string() },
		async ({ module }) => {
			const m = k.modules.find((x) => x.id === module);
			if (!m?.rebuild) throw new Error(`module ${module} has no rebuild`);
			return m.rebuild(ctx);
		},
	);

	tool(
		server,
		"retry_document",
		"Reads a document again from the start, e.g. after it failed or was misfiled.",
		{ id: z.string(), note: z.string().optional() },
		async ({ id, note }) => {
			if (note) ctx.vault.update(id, { note });
			intake.retry(id);
			await intake.drain();
			return docSummary(ctx.vault.get(id) ?? { id });
		},
	);

	tool(
		server,
		"repair",
		"Sends a problem with the system itself (a page that errors, a job that keeps failing, data that is wrong) to Claude Code, which fixes the code on a branch, ships it only if every check passes, and restarts the worker. Causes outside the code come back as what the owner must do. Takes up to 40 minutes.",
		{ problem: z.string().describe("Everything known: what happened, where, error text") },
		async ({ problem }) => heal(k, problem, "owner report"),
	);

	tool(server, "profile_schema", "The shape of `update_me`.", {}, () => z.toJSONSchema(Me));
}

function docSummary(d: Partial<import("../../core/vault.ts").Doc>) {
	return {
		id: d.id,
		filename: d.filename,
		status: d.status,
		kind: d.kind,
		domain: d.domain,
		title: d.title,
		date: d.docDate,
		summary: d.summary,
		error: d.error,
		path: d.path,
	};
}
