import type { Ctx } from "../../core/context.ts";
import { run } from "../../core/db.ts";
import { secret } from "../../core/env.ts";
import type { BrainModule, Connection } from "../../core/module.ts";
import { addDays } from "../../core/time.ts";
import { money } from "../../ui/kit.ts";
import { latestBalances, monthSummary, recordNetWorth, spendTrend } from "./analysis.ts";
import { categorizeUnknown, pairTransfers } from "./categorize.ts";
import { applyFx, applySimplefin, SIMPLEFIN_SOURCE, syncFx, syncSimplefin } from "./connectors.ts";
import {
	applyStatement,
	EXTRACT_KINDS,
	extractors,
	FILE_SOURCE,
	handlers,
	matchReceipts,
} from "./imports.ts";
import { backfillHome, monthOf } from "./model.ts";
import { routes, spendingTone } from "./pages.ts";
import type { ParsedStatement } from "./parse.ts";
import { monthlyReportJob } from "./report.ts";
import { financeSeries } from "./series.ts";
import { tools } from "./tools.ts";
import { refreshSubscriptions, watch } from "./watch.ts";

/**
 * Money: every account, transaction, balance, budget, and subscription, from the SimpleFIN bank
 * feed and from statements and exports the owner drops in. See docs/modules/finance.md.
 */

async function brief(ctx: Ctx): Promise<string> {
	const home = ctx.cfg.owner.homeCurrency;
	const month = monthOf(ctx.today());
	const s = monthSummary(ctx, month);
	const t = spendingTone(ctx, month);
	const bals = latestBalances(ctx);
	if (s.count === 0 && bals.length === 0)
		return "No financial data yet: no bank feed connected and no statements imported.";
	const top = Object.entries(s.byCategory)
		.sort((a, b) => b[1] - a[1])
		.slice(0, 5)
		.map(([c, v]) => `${c} ${money(v, home)}`)
		.join(", ");
	return [
		`This month (${month}, ${Math.round(t.elapsed * 100)}% elapsed): spent ${money(s.spent, home)}${t.budget ? ` of ${money(t.budget, home)} budgeted` : ""}, income ${money(s.income, home)}. Top: ${top || "none"}.`,
		bals.length
			? `Net worth ${money(
					bals.reduce((x, b) => x + (b.home ?? 0), 0),
					home,
				)} across ${bals.length} accounts (balances as of ${bals.map((b) => b.day).sort()[0]} or later).`
			: "No balances recorded.",
		s.uncategorized ? `${s.uncategorized} transactions uncategorized.` : "",
	]
		.filter(Boolean)
		.join(" ");
}

function connections(ctx: Ctx): Connection[] {
	const last = ctx.kv.get<number>("finance.simplefin.lastSync", 0);
	const errors = ctx.kv.get<string[]>("finance.simplefin.errors", []);
	const sf = secret("SIMPLEFIN_ACCESS_URL");
	const files = (inst: RegExp) =>
		ctx.vault
			.list({ domain: "finance", limit: 200 })
			.filter((d) => inst.test(`${d.title} ${d.filename}`));
	const fileConn = (id: string, label: string, re: RegExp, steps: string[]): Connection => {
		const got = files(re);
		return {
			id,
			label,
			status: got.length ? "connected" : "available",
			detail: got.length
				? `${got.length} file(s) imported; latest ${got[0]?.docDate ?? got[0]?.createdAt.slice(0, 10)}.`
				: "No files yet.",
			steps,
		};
	};
	return [
		{
			id: "simplefin",
			label: "Bank feed (SimpleFIN)",
			status: !sf
				? "available"
				: errors.length || Date.now() - last > 3 * 86_400_000
					? "error"
					: "connected",
			detail: !sf
				? "Pulls balances and transactions from US banks every 6 hours, read-only."
				: errors.length
					? errors.join(" ")
					: last
						? `Last sync ${Math.round((Date.now() - last) / 3_600_000)} h ago.`
						: "Connected; waiting for the first sync.",
			steps: [
				"Open https://beta-bridge.simplefin.org and buy access (about $15 a year).",
				"In the bridge, connect your banks, cards, and brokerages.",
				'Create a setup token there and paste it on the Today page ("connect SimpleFIN: <token>"), or call `connect_simplefin`.',
			],
		},
		fileConn("apple-card", "Apple Card and Apple Cash", /apple/i, [
			"On the iPhone: Wallet > Apple Card > Card Balance > a monthly statement > Export Transactions.",
			"Choose CSV (or OFX) and save to iCloud Drive > Second Brain > Inbox.",
			"Once a month, after the statement closes.",
		]),
		fileConn("statements", "Bank e-statements (any bank, any language)", /statement|對帳單/i, [
			"Download the monthly e-statement PDF (from the email or online banking); statements arriving in Gmail are taken on their own.",
			"Add the statement password to PDF_PASSWORDS in .env (comma-separated; banks often use an ID number or birth date).",
			"Save the PDF to iCloud Drive > Second Brain > Inbox.",
		]),
		fileConn(
			"brokerage",
			"Brokerage statements",
			/robinhood|schwab|fidelity|brokerage|securities/i,
			[
				"From the brokerage's app or site, download monthly statements or an account activity CSV.",
				"Save to iCloud Drive > Second Brain > Inbox. The bank feed covers balances once SimpleFIN is connected.",
			],
		),
		{
			id: "turbotax",
			label: "TurboTax",
			status: "available",
			detail:
				"TurboTax has no API. The Taxes page exports a packet (every tax form of the year and a summary) to import or hand to an accountant.",
		},
	];
}

async function home(ctx: Ctx) {
	const cur = ctx.cfg.owner.homeCurrency;
	const month = monthOf(ctx.today());
	const t = spendingTone(ctx, month);
	if (t.spent === 0 && monthSummary(ctx, month).count === 0) return null;
	const trend = spendTrend(ctx, month, 6).map((x) => x.spent);
	const pace = t.budget ? t.spent / (t.budget * Math.max(t.elapsed, 0.05)) : null;
	return {
		title: "Money",
		href: "/finance",
		headline: money(t.spent, cur),
		detail: t.budget
			? t.budget - t.spent >= 0
				? `${money(t.budget - t.spent, cur)} left this month`
				: `${money(t.spent - t.budget, cur)} over budget`
			: "spent this month",
		tone:
			pace === null
				? ("neutral" as const)
				: pace > 1.15
					? ("alert" as const)
					: pace > 1
						? ("watch" as const)
						: ("good" as const),
		spark: trend,
	};
}

/** Deletes everything this module derived and replays the raw layer and the statement documents. */
async function rebuild(ctx: Ctx): Promise<string> {
	const sources = [
		SIMPLEFIN_SOURCE,
		FILE_SOURCE,
		"finance.statement",
		"finance.receipt",
		"finance.fx",
		"finance",
	];
	for (const s of sources) ctx.onto.deleteBySource(s);
	run(ctx.db, "DELETE FROM observation WHERE source LIKE 'finance:%'");
	for (const r of ctx.raw.iterate("finance.fx")) applyFx(ctx, r.payload);
	for (const r of ctx.raw.iterate(SIMPLEFIN_SOURCE)) applySimplefin(ctx, r.payload);
	for (const r of ctx.raw.iterate(FILE_SOURCE))
		applyStatement(ctx, r.payload as ParsedStatement, FILE_SOURCE, r.externalId);
	const ex = extractors(ctx);
	let docs = 0;
	for (const kind of EXTRACT_KINDS) {
		const e = ex.find((x) => x.kind === kind);
		if (!e) continue;
		for (const d of ctx.vault.list({ kind, status: "understood", limit: 10_000 })) {
			const parsed = e.schema.safeParse(d.data);
			if (!parsed.success) continue;
			await e.apply(d, parsed.data);
			docs++;
		}
	}
	backfillHome(ctx);
	pairTransfers(ctx, "1900-01-01");
	refreshSubscriptions(ctx);
	recordNetWorth(ctx);
	return `rebuilt from raw and ${docs} statement document(s)`;
}

export const financeModule: BrainModule = {
	dailySeries: financeSeries,
	id: "finance",
	title: "Money",
	description:
		"Every account, transaction, budget, and subscription; monthly reports with what to change.",
	icon: "money",
	nav: 2,
	jobs: (ctx) => [
		{
			id: "finance.simplefin",
			schedule: { every: 360 },
			enabled: () => Boolean(secret("SIMPLEFIN_ACCESS_URL")),
			run: () => syncSimplefin(ctx),
		},
		{ id: "finance.fx", schedule: { every: 720 }, run: () => syncFx(ctx) },
		{
			id: "finance.categorize",
			schedule: { every: 30 },
			run: async () => {
				const paired = pairTransfers(ctx, addDays(ctx.today(), -60));
				const n = await categorizeUnknown(ctx);
				const receipts = matchReceipts(ctx);
				return paired || n || receipts
					? `${paired} transfer sides, ${n} categorized, ${receipts} receipt(s) matched`
					: undefined;
			},
		},
		{
			id: "finance.watch",
			schedule: { every: 180 },
			run: async () => {
				recordNetWorth(ctx);
				return watch(ctx);
			},
		},
		{
			id: "finance.report",
			schedule: { at: "09:00", monthDay: 1 },
			run: () => monthlyReportJob(ctx),
		},
	],
	handlers,
	extractors,
	tools,
	routes,
	home,
	brief,
	connections,
	rebuild,
};
