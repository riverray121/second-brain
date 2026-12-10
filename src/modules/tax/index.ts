import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { BrainModule, HomeCard } from "../../core/module.ts";
import { tool } from "../../core/tool.ts";
import {
	ago,
	empty,
	hero,
	html,
	page,
	pill,
	ring,
	rows,
	section,
	shortDate,
} from "../../ui/kit.ts";
import { extractors } from "./forms.ts";
import { buildPacket } from "./packet.ts";
import {
	computeYear,
	daysUntil,
	filingYear,
	markDone,
	SOURCES,
	saveYear,
	setExpectation,
	type TaxYear,
	taxDocs,
} from "./rules.ts";

/**
 * Taxes: every tax form filed by year, a checklist of what is still missing, deadlines (including
 * the rules for a US citizen living abroad), and a packet for TurboTax or an accountant.
 * See docs/modules/tax.md.
 */

/** Recomputes the filing year and raises in-season findings (January through October). */
function watch(ctx: Ctx): string {
	const today = ctx.today();
	const year = filingYear(today);
	const y = computeYear(ctx, year);
	saveYear(ctx, y);
	const month = Number(today.slice(5, 7));
	if (month > 10) return `tax year ${year}: out of season`;
	const keep = new Set<string>();
	const raise = (i: Parameters<Ctx["insights"]["raise"]>[0]) => {
		keep.add(i.key);
		ctx.insights.raise(i);
	};
	for (const e of y.expected) {
		if (e.received || daysUntil(e.availableBy, today) < 7) continue;
		raise({
			key: `tax.missing.${year}.${e.id}`,
			module: "tax",
			level: "digest",
			title: `${e.form} from ${e.payer} has not arrived`,
			body: `It is usually available by ${shortDate(e.availableBy)}. Download it from ${e.payer} and drop it in the Inbox.`,
			suggestions: [{ label: "Tax checklist", href: "/tax" }],
		});
	}
	for (const d of y.deadlines) {
		if (d.done) continue;
		const left = daysUntil(today, d.due);
		if (left < 0 || left > 30) continue;
		const week = left <= 7;
		raise({
			key: `tax.deadline.${year}.${d.id}.${week ? 7 : 30}`,
			module: "tax",
			level: week ? "urgent" : "digest",
			title: `${d.label} due ${ago(d.due, today)}`,
			body: `${shortDate(d.due)}. ${d.note}`,
			evidence: [d.source],
			suggestions: [{ label: "Tax checklist", href: "/tax" }],
		});
	}
	if (y.fbar?.required) {
		raise({
			key: `tax.fbar.${year}`,
			module: "tax",
			level: "digest",
			title: `FBAR is likely required for ${year}`,
			body: `Your foreign accounts' highest balances add up to about USD ${y.fbar.aggregateMaxUsd.toLocaleString("en-US")}, over the USD 10,000 threshold. Check the FinCEN 114 rules.`,
			evidence: [SOURCES.fbar],
		});
	}
	ctx.insights.resolveMissing(`tax.missing.${year}.`, keep);
	return `tax year ${year}: ${y.expected.filter((e) => e.received).length}/${y.expected.length} expected documents`;
}

function yearPage(ctx: Ctx, year: number): string {
	const today = ctx.today();
	const y = computeYear(ctx, year);
	const got = y.expected.filter((e) => e.received).length;
	const docs = taxDocs(ctx, year);
	const next = y.deadlines
		.filter((d) => !d.done && daysUntil(today, d.due) >= 0)
		.sort((a, b) => a.due.localeCompare(b.due))[0];
	const body = html`
		${hero(`Tax year ${year}`, { eyebrow: "Taxes", lede: next ? `Next: ${next.label}, ${shortDate(next.due)} (${ago(next.due, today)}).` : "No open deadlines." })}
		<div class="panel" style="display:flex;gap:16px;align-items:center">
			${ring(y.expected.length ? got / y.expected.length : 0, `${got}/${y.expected.length}`, got === y.expected.length && y.expected.length > 0 ? "good" : "accent")}
			<div><div class="row-title">${y.expected.length ? `${got} of ${y.expected.length} expected documents in` : "No documents expected yet"}</div>
			<div class="row-sub">Expected from your accounts, last year's forms, and what you tell me.</div>
			${docs.length ? html`<div style="margin-top:10px"><a class="button" href="/tax/${String(year)}/packet.zip">Download packet</a></div>` : ""}</div>
		</div>
		${section(
			"Checklist",
			y.expected.length
				? rows(
						y.expected.map((e) => ({
							title: `${e.form}, ${e.payer}`,
							sub: e.received ? "received" : `${e.reason} · usually by ${shortDate(e.availableBy)}`,
							right: pill(
								e.received ? "In" : "Waiting",
								e.received ? "good" : daysUntil(e.availableBy, today) > 0 ? "watch" : "neutral",
							),
							...(e.received ? { href: `/vault/${e.received}` } : {}),
						})),
					)
				: empty(
						"Nothing expected yet",
						"Connect accounts or drop last year's return, and I will know which forms to wait for.",
					),
		)}
		${section(
			"Deadlines",
			rows(
				y.deadlines.map((d) => ({
					title: d.label,
					sub: d.note,
					right: shortDate(d.due, today),
					rightSub: d.done
						? "done"
						: html`<button class="button quiet small" data-post="/tax/api/done" data-body="${JSON.stringify({ year, id: d.id })}" data-done="Marked done" data-reload>Mark done</button>`,
				})),
			),
		)}
		${
			y.fbar
				? section(
						"Foreign accounts",
						html`<div class="panel"><p class="prose">${y.fbar.required ? "FBAR likely required" : "FBAR not indicated"}: the highest balances of your foreign accounts add up to about USD ${y.fbar.aggregateMaxUsd.toLocaleString("en-US")} (threshold USD 10,000). <a href="${SOURCES.fbar}">IRS FBAR page</a>.</p>
						${y.form8938?.mayApply ? html`<p class="prose">Form 8938 may also apply (year-end USD ${y.form8938.yearEndUsd.toLocaleString("en-US")}). <a href="${SOURCES.form8938}">Thresholds</a>.</p>` : ""}</div>
						${y.fbar.accounts.length ? rows(y.fbar.accounts.map((a) => ({ title: a.name, sub: a.currency, right: `USD ${a.maxUsd.toLocaleString("en-US")}`, rightSub: "highest" }))) : ""}`,
					)
				: ""
		}
		${y.considerations.length ? section("Worth checking", rows(y.considerations.map((c) => ({ title: c.label, href: c.source })))) : ""}
		${section("Documents", docs.length ? rows(docs.map((d) => ({ title: `${d.props.form}, ${d.props.payer}`, sub: `${d.props.country} · ${d.props.currency}`, href: `/vault/${d.props.doc}` }))) : empty("No tax documents yet", "Drop W-2s, 1099s, and last year's return into the Inbox."))}
		<p class="muted small">These are checks from your own data, not tax advice.</p>`;
	return page(ctx, { title: `Taxes ${year}`, active: "/tax", body });
}

function routes(app: Hono, ctx: Ctx): void {
	app.get("/", (c) => c.html(yearPage(ctx, filingYear(ctx.today()))));
	app.get("/:year{\\d{4}}", (c) => c.html(yearPage(ctx, Number(c.req.param("year")))));
	app.get("/:year{\\d{4}}/packet.zip", async (c) => {
		const year = Number(c.req.param("year"));
		const zip = await buildPacket(ctx, year);
		return c.body(readFileSync(zip), 200, {
			"content-type": "application/zip",
			"content-disposition": `attachment; filename="tax-${year}.zip"`,
		});
	});
	app.post("/api/done", async (c) => {
		const b = z.object({ year: z.number().int(), id: z.string() }).parse(await c.req.json());
		return c.json(markDone(ctx, b.year, b.id, true));
	});
}

function tools(server: McpServer, ctx: Ctx): void {
	const Year = z.number().int().min(2000).max(2100);
	tool(
		server,
		"tax_status",
		"A tax year's checklist: expected forms (received or missing), deadlines, FBAR and Form 8938 tests for a US citizen abroad. Default: the year being filed now.",
		{ year: Year.optional() },
		({ year }) => computeYear(ctx, year ?? filingYear(ctx.today())),
	);
	tool(
		server,
		"tax_documents",
		"Every tax form and return stored for a year, with the amounts read from it.",
		{ year: Year },
		({ year }) => taxDocs(ctx, year).map((d) => ({ id: d.id, ...d.props })),
	);
	tool(
		server,
		"tax_packet",
		"Zips every tax document of a year with a summary for TurboTax or an accountant. Returns the zip path.",
		{ year: Year },
		async ({ year }) => ({
			path: await buildPacket(ctx, year),
			url: ctx.url(`/tax/${year}/packet.zip`),
		}),
	);
	tool(
		server,
		"tax_expect",
		"Tells the checklist to expect (or stop expecting) a form from a payer for a year.",
		{ year: Year, form: z.string(), payer: z.string(), expected: z.boolean() },
		({ year, form, payer, expected }) => setExpectation(ctx, year, form, payer, expected),
	);
	tool(
		server,
		"tax_mark_done",
		"Marks a tax deadline done (or not) so it stops raising findings. Ids: us-return, fbar, tw-return.",
		{ year: Year, id: z.string(), done: z.boolean().optional() },
		({ year, id, done }) => markDone(ctx, year, id, done ?? true),
	);
}

async function home(ctx: Ctx): Promise<HomeCard | null> {
	const today = ctx.today();
	if (Number(today.slice(5, 7)) > 10) return null;
	const y: TaxYear = computeYear(ctx, filingYear(today));
	if (y.expected.length === 0 && y.received.length === 0) return null;
	const got = y.expected.filter((e) => e.received).length;
	const next = y.deadlines
		.filter((d) => !d.done && daysUntil(today, d.due) >= 0)
		.sort((a, b) => a.due.localeCompare(b.due))[0];
	const left = next ? daysUntil(today, next.due) : null;
	return {
		title: `Taxes ${y.year}`,
		href: "/tax",
		headline: `${got} of ${y.expected.length} forms`,
		...(next ? { detail: `${next.label} ${ago(next.due, today)}` } : {}),
		tone:
			left !== null && left <= 7
				? "alert"
				: left !== null && left <= 30
					? "watch"
					: got === y.expected.length
						? "good"
						: "neutral",
	};
}

async function brief(ctx: Ctx): Promise<string> {
	const y = computeYear(ctx, filingYear(ctx.today()));
	const missing = y.expected.filter((e) => !e.received);
	return [
		`Tax year ${y.year}: ${y.received.length} documents stored; ${missing.length ? `missing ${missing.map((e) => `${e.form} (${e.payer})`).join(", ")}` : "nothing expected is missing"}.`,
		`Deadlines: ${y.deadlines.map((d) => `${d.label} ${d.due}${d.done ? " done" : ""}`).join("; ")}.`,
		y.fbar
			? `FBAR test: foreign max balances total USD ${y.fbar.aggregateMaxUsd} (${y.fbar.required ? "likely required" : "under threshold"}).`
			: "",
		y.abroad ? "Owner is a US citizen living abroad." : "",
	]
		.filter(Boolean)
		.join(" ");
}

export const taxModule: BrainModule = {
	id: "tax",
	title: "Taxes",
	description:
		"Tax forms by year, what is still missing, deadlines (US abroad and Taiwan), and a packet for filing.",
	icon: "tax",
	nav: 20,
	jobs: (ctx) => [{ id: "tax.watch", schedule: { at: "08:00" }, run: async () => watch(ctx) }],
	extractors,
	tools,
	routes,
	home,
	brief,
	connections: () => [
		{
			id: "turbotax",
			label: "TurboTax",
			status: "available",
			detail:
				"TurboTax has no API. Download the year's packet from the Taxes page (every form plus a summary) and enter or upload the forms in TurboTax, or send the packet to an accountant.",
		},
	],
	rebuild: async (ctx) => {
		ctx.onto.deleteBySource("tax");
		let n = 0;
		for (const e of extractors(ctx)) {
			for (const d of ctx.vault.list({ kind: e.kind, status: "understood", limit: 10_000 })) {
				const parsed = e.schema.safeParse(d.data);
				if (!parsed.success) continue;
				await e.apply(d, parsed.data);
				n++;
			}
		}
		saveYear(ctx, computeYear(ctx, filingYear(ctx.today())));
		return `rebuilt ${n} tax document(s)`;
	},
};
