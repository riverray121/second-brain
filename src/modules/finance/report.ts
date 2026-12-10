import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { money } from "../../ui/kit.ts";
import { budgets, merchantsFor, monthlyCost, monthSummary, subscriptions } from "./analysis.ts";
import { monthOf, monthRange, prevMonth } from "./model.ts";

/** The monthly money report: what happened, how it compares, and what to change. */

export interface ReportProps extends Record<string, unknown> {
	month: string;
	currency: string;
	spent: number;
	income: number;
	net: number;
	savingsRate: number | null;
	categories: { category: string; spent: number; budget: number | null; average: number }[];
	topMerchants: { merchant: string; total: number; count: number }[];
	changes: { category: string; delta: number }[];
	subscriptionsMonthly: number;
	subscriptions: { merchant: string; monthly: number; cadence: string }[];
	netWorthStart: number | null;
	netWorthEnd: number | null;
	headline: string;
	recommendations: { action: string; why: string; monthlyEffect: number }[];
	generatedAt: string;
}

const Advice = z.object({
	headline: z.string().describe("One plain sentence on how the month went, with the main number"),
	recommendations: z
		.array(
			z.object({
				action: z
					.string()
					.describe("One concrete behavior change, e.g. 'Cap food delivery at 4 orders a week'"),
				why: z.string().describe("The data behind it, with numbers"),
				monthlyEffect: z
					.number()
					.describe("Estimated money kept per month in the home currency, positive"),
			}),
		)
		.max(5),
});

function networthOn(
	ctx: Ctx,
	from: string,
	to: string,
): { start: number | null; end: number | null } {
	const s = ctx.onto.series("networth", { from, to });
	return { start: s[0]?.value ?? null, end: s.at(-1)?.value ?? null };
}

export async function buildReport(ctx: Ctx, month: string): Promise<ReportProps | null> {
	const cur = ctx.cfg.owner.homeCurrency;
	const sum = monthSummary(ctx, month);
	if (sum.count === 0) return null;
	const prior = [1, 2, 3].map((n) => monthSummary(ctx, prevMonth(month, n)));
	const budget = new Map(budgets(ctx, month).map((b) => [b.category, b.monthly]));
	const cats = new Set([
		...Object.keys(sum.byCategory),
		...prior.flatMap((p) => Object.keys(p.byCategory)),
	]);
	const categories = [...cats]
		.map((c) => ({
			category: c,
			spent: sum.byCategory[c] ?? 0,
			budget: budget.get(c) ?? null,
			average: Math.round(prior.reduce((s, p) => s + (p.byCategory[c] ?? 0), 0) / 3),
		}))
		.filter((c) => c.spent > 0 || c.average > 0)
		.sort((a, b) => b.spent - a.spent);
	const changes = categories
		.map((c) => ({ category: c.category, delta: Math.round(c.spent - c.average) }))
		.filter((c) => Math.abs(c.delta) >= 25)
		.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
		.slice(0, 5);
	const { from, to } = monthRange(month);
	const topMerchants = merchantsFor(ctx, from, to).slice(0, 10);
	const subs = subscriptions(ctx).map((s) => ({
		merchant: s.props.merchant,
		monthly: Math.round(monthlyCost(s.props) * 100) / 100,
		cadence: s.props.cadence,
	}));
	const subsMonthly = Math.round(subs.reduce((s, x) => s + x.monthly, 0));
	const nw = networthOn(ctx, from, to);
	const facts = [
		`Month ${month}, amounts in ${cur}.`,
		`Spent ${sum.spent}, income ${sum.income}, net ${sum.net}, savings rate ${sum.savingsRate === null ? "unknown" : `${Math.round(sum.savingsRate * 100)}%`}.`,
		`By category (spent | budget | 3-month average): ${categories.map((c) => `${c.category} ${c.spent} | ${c.budget ?? "-"} | ${c.average}`).join("; ")}.`,
		`Top merchants: ${topMerchants.map((m) => `${m.merchant} ${m.total} (${m.count}x)`).join("; ")}.`,
		`Subscriptions ${subsMonthly}/month: ${subs.map((s) => `${s.merchant} ${s.monthly}`).join("; ") || "none"}.`,
		nw.start !== null && nw.end !== null ? `Net worth ${nw.start} -> ${nw.end}.` : "",
	].join("\n");
	const advice = await ctx.llm.json({
		name: "finance-monthly-report",
		system: `You review one person's monthly spending from their own records. Give at most five concrete behavior changes that would keep the most money for the least effort, each with the estimated money kept per month. Base every point on the numbers given; never invent spending. No generic advice (no "make a budget"), no filler, no praise, no metaphors.`,
		prompt: facts,
		schema: Advice,
	});
	return {
		month,
		currency: cur,
		spent: sum.spent,
		income: sum.income,
		net: sum.net,
		savingsRate: sum.savingsRate,
		categories,
		topMerchants,
		changes,
		subscriptionsMonthly: subsMonthly,
		subscriptions: subs,
		netWorthStart: nw.start,
		netWorthEnd: nw.end,
		headline: advice.headline,
		recommendations: advice.recommendations,
		generatedAt: new Date().toISOString(),
	};
}

/** Builds last month's report, stores it as `report:<YYYY-MM>`, and pushes a link once. */
export async function monthlyReportJob(ctx: Ctx): Promise<string> {
	const month = prevMonth(monthOf(ctx.today()));
	const r = await buildReport(ctx, month);
	if (!r) return `no transactions in ${month}`;
	const existed = ctx.onto.get(`report:${month}`);
	ctx.onto.upsert<ReportProps>({
		type: "report",
		key: month,
		title: `Money in ${month}`,
		props: r,
		source: "finance",
	});
	if (!existed) {
		const top = r.recommendations[0];
		await ctx.notify.push({
			title: `Money in ${monthName(month)}`,
			body: `${r.headline}${top ? `\nTop change: ${top.action} (about ${money(top.monthlyEffect, r.currency)} a month).` : ""}`,
			url: ctx.url(`/finance/reports/${month}`),
		});
	}
	return `report for ${month}: spent ${r.spent} ${r.currency}`;
}

export function monthName(month: string): string {
	return new Date(`${month}-15T12:00:00Z`).toLocaleDateString("en-US", {
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	});
}
