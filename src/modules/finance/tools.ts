import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { tool } from "../../core/tool.ts";
import {
	budgets,
	latestBalances,
	merchantsFor,
	monthlyCost,
	monthSummary,
	setBudget,
	subscriptions,
} from "./analysis.ts";
import { recategorize } from "./categorize.ts";
import { claimSimplefin, syncSimplefin } from "./connectors.ts";
import { CATEGORIES, monthOf, txnRows } from "./model.ts";
import { buildReport, type ReportProps } from "./report.ts";

const Month = z
	.string()
	.regex(/^\d{4}-\d{2}$/)
	.describe("YYYY-MM");
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export function tools(server: McpServer, ctx: Ctx): void {
	const home = ctx.cfg.owner.homeCurrency;

	tool(
		server,
		"spending",
		`Spending and income for a month (default this month), in ${home}: totals, by category, top merchants, and budgets. Transfers and investments are not spending; refunds reduce it.`,
		{ month: Month.optional() },
		({ month }) => {
			const m = month ?? monthOf(ctx.today());
			const s = monthSummary(ctx, m);
			return {
				...s,
				currency: home,
				byMerchant: undefined,
				topMerchants: merchantsFor(ctx, `${m}-01`, `${m}-31`).slice(0, 15),
				budgets: budgets(ctx, m),
			};
		},
	);

	tool(
		server,
		"transactions",
		"Transactions, newest first. Filter by date range, category (or 'none' for uncategorized), merchant text, or account id.",
		{
			from: Day.optional(),
			to: Day.optional(),
			category: z.string().optional(),
			merchant: z.string().optional(),
			account: z.string().optional(),
			limit: z.number().int().max(500).optional(),
		},
		(q) => {
			const clauses: string[] = ["1 = 1"];
			const params: string[] = [];
			if (q.from) clauses.push("json_extract(props, '$.date') >= ?") && params.push(q.from);
			if (q.to) clauses.push("json_extract(props, '$.date') <= ?") && params.push(q.to);
			if (q.category === "none") clauses.push("json_extract(props, '$.category') IS NULL");
			else if (q.category)
				clauses.push("json_extract(props, '$.category') = ?") && params.push(q.category);
			if (q.merchant)
				clauses.push(
					"(json_extract(props, '$.merchant') LIKE ? OR json_extract(props, '$.description') LIKE ?)",
				) && params.push(`%${q.merchant}%`, `%${q.merchant}%`);
			if (q.account) clauses.push("json_extract(props, '$.account') = ?") && params.push(q.account);
			return txnRows(ctx, clauses.join(" AND "), ...params)
				.slice(0, q.limit ?? 100)
				.map((t) => ({ id: t.id, ...t.props }));
		},
	);

	tool(
		server,
		"recategorize",
		"Sets a transaction's category. Becomes a rule: every transaction from the same merchant, past and future, follows.",
		{ id: z.string().describe("txn:<key>"), category: z.enum(CATEGORIES) },
		({ id, category }) => ({ updated: recategorize(ctx, id, category) }),
	);

	tool(
		server,
		"set_budget",
		`Sets a monthly budget for a category in ${home}; null removes it (the typical month is used instead).`,
		{ category: z.enum(CATEGORIES), monthly: z.number().nonnegative().nullable() },
		({ category, monthly }) => {
			setBudget(ctx, category, monthly);
			return budgets(ctx, monthOf(ctx.today()));
		},
	);

	tool(
		server,
		"accounts",
		"Every account with its latest balance, in its own currency and the home currency.",
		{},
		() =>
			latestBalances(ctx).map((b) => ({
				id: b.account.id,
				title: b.account.title,
				...b.account.props,
				holdings: b.account.props.holdings,
				balance: b.value,
				asOf: b.day,
				balanceHome: b.home,
			})),
	);

	tool(
		server,
		"net_worth",
		`Net worth in ${home} over time, one value per day it was recorded.`,
		{ from: Day.optional() },
		({ from }) => ({
			currency: home,
			now: latestBalances(ctx).reduce((s, b) => s + (b.home ?? 0), 0),
			series: ctx.onto
				.series("networth", from ? { from } : {})
				.map((o) => ({ day: o.day, value: o.value })),
		}),
	);

	tool(
		server,
		"subscriptions",
		"Detected recurring charges with cadence, amount, monthly cost, and next expected date.",
		{},
		() =>
			subscriptions(ctx).map((s) => ({
				...s.props,
				monthlyCost: Math.round(monthlyCost(s.props) * 100) / 100,
			})),
	);

	tool(
		server,
		"finance_report",
		"The monthly money report for a month: stored if it exists, otherwise written now (uses the model).",
		{ month: Month },
		async ({ month }) =>
			ctx.onto.get<ReportProps>(`report:${month}`)?.props ??
			(await buildReport(ctx, month)) ??
			`no transactions in ${month}`,
	);

	tool(
		server,
		"connect_simplefin",
		"Connects the SimpleFIN Bridge bank feed with the one-time setup token from beta-bridge.simplefin.org, then syncs.",
		{ setup_token: z.string() },
		async ({ setup_token }) => {
			const url = await claimSimplefin(setup_token);
			return { connected: url, sync: await syncSimplefin(ctx) };
		},
	);
}
