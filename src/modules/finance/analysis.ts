import type { Ctx } from "../../core/context.ts";
import { all } from "../../core/db.ts";
import { noonOf } from "../../core/ontology.ts";
import { addDays, daysBetween } from "../../core/time.ts";
import {
	type Account,
	accounts,
	CATEGORIES,
	monthRange,
	NOT_SPENDING,
	prevMonth,
	slug,
	type Txn,
	toHome,
	txnRows,
	txnsBetween,
} from "./model.ts";

/** Spending, income, budgets, subscriptions, and net worth, all derived from the ontology. */

export function homeValue(ctx: Ctx, t: Txn): number | null {
	if (t.props.amountHome !== null) return t.props.amountHome;
	return t.props.currency === ctx.cfg.owner.homeCurrency ? t.props.amount : null;
}

/** Whether a transaction counts toward spending (refunds count, negatively). */
export function isSpending(t: Txn): boolean {
	return !t.props.transfer && !NOT_SPENDING.has(t.props.category ?? "");
}

export interface MonthSummary {
	month: string;
	spent: number;
	income: number;
	net: number;
	savingsRate: number | null;
	byCategory: Record<string, number>;
	byMerchant: Record<string, number>;
	count: number;
	uncategorized: number;
	/** Transactions whose currency has no known rate yet; left out of the totals. */
	unconverted: number;
}

export function summarize(ctx: Ctx, txns: Txn[], month: string): MonthSummary {
	const byCategory: Record<string, number> = {};
	const byMerchant: Record<string, number> = {};
	let spent = 0;
	let income = 0;
	let uncategorized = 0;
	let unconverted = 0;
	for (const t of txns) {
		const v = homeValue(ctx, t);
		if (v === null) {
			unconverted++;
			continue;
		}
		if (t.props.category === null) uncategorized++;
		if (t.props.category === "Income" && !t.props.transfer) income += v;
		if (!isSpending(t)) continue;
		const cat = t.props.category ?? "Other";
		byCategory[cat] = (byCategory[cat] ?? 0) - v;
		byMerchant[t.props.merchant] = (byMerchant[t.props.merchant] ?? 0) - v;
		spent -= v;
	}
	const round = (n: number) => Math.round(n * 100) / 100;
	for (const k of Object.keys(byCategory)) byCategory[k] = round(byCategory[k] ?? 0);
	return {
		month,
		spent: round(spent),
		income: round(income),
		net: round(income - spent),
		savingsRate: income > 0 ? (income - spent) / income : null,
		byCategory,
		byMerchant,
		count: txns.length,
		uncategorized,
		unconverted,
	};
}

export function monthSummary(ctx: Ctx, month: string): MonthSummary {
	const { from, to } = monthRange(month);
	return summarize(ctx, txnsBetween(ctx, from, to), month);
}

function median(xs: number[]): number {
	const s = [...xs].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

/** Median spend per category over the three full months before `month`, rounded up to $10. */
export function suggestBudgets(ctx: Ctx, month: string): Record<string, number> {
	const prior = [1, 2, 3].map((n) => monthSummary(ctx, prevMonth(month, n)));
	const out: Record<string, number> = {};
	for (const cat of CATEGORIES) {
		if (NOT_SPENDING.has(cat)) continue;
		const m = median(prior.map((p) => Math.max(0, p.byCategory[cat] ?? 0)));
		if (m > 0) out[cat] = Math.ceil(m / 10) * 10;
	}
	return out;
}

export interface BudgetLine {
	category: string;
	monthly: number;
	source: "owner" | "suggested";
}

export function setBudget(ctx: Ctx, category: string, monthly: number | null): void {
	if (!(CATEGORIES as readonly string[]).includes(category))
		throw new Error(`unknown category ${category}`);
	const key = slug(category);
	if (monthly === null) {
		ctx.onto.remove(`budget:${key}`);
		return;
	}
	ctx.onto.upsert({
		type: "budget",
		key,
		title: category,
		props: { category, monthly, source: "owner" },
		source: "owner",
	});
}

/** The owner's budgets, with suggestions filling categories they have not set. */
export function budgets(ctx: Ctx, month: string): BudgetLine[] {
	const own = new Map(
		ctx.onto
			.list<{ category: string; monthly: number }>("budget")
			.map((b) => [b.props.category, b.props.monthly]),
	);
	const suggested = suggestBudgets(ctx, month);
	const cats = new Set([...own.keys(), ...Object.keys(suggested)]);
	return [...cats].map((c) =>
		own.has(c)
			? { category: c, monthly: own.get(c) as number, source: "owner" as const }
			: { category: c, monthly: suggested[c] as number, source: "suggested" as const },
	);
}

// ---------- subscriptions ----------

export interface SubscriptionProps extends Record<string, unknown> {
	merchant: string;
	cadence: "weekly" | "monthly" | "yearly";
	amount: number;
	currency: string;
	amountHome: number | null;
	previousAmount: number | null;
	firstSeen: string;
	lastDate: string;
	nextDate: string;
	charges: number;
}

const CADENCES = [
	{ cadence: "weekly", days: 7, min: 5, max: 9, need: 3 },
	{ cadence: "monthly", days: 30, min: 26, max: 35, need: 3 },
	{ cadence: "yearly", days: 365, min: 350, max: 380, need: 2 },
] as const;

/**
 * Recurring charges: the same merchant charging a similar amount (within 20% of the median) at a
 * regular weekly, monthly, or yearly interval. Returns the detected set; the caller stores it.
 */
export function detectSubscriptions(txns: Txn[], today: string): SubscriptionProps[] {
	const groups = new Map<string, Txn[]>();
	for (const t of txns) {
		if (t.props.amount >= 0 || t.props.transfer || NOT_SPENDING.has(t.props.category ?? ""))
			continue;
		const list = groups.get(t.props.merchant) ?? [];
		list.push(t);
		groups.set(t.props.merchant, list);
	}
	const out: SubscriptionProps[] = [];
	for (const [merchant, list] of groups) {
		const sorted = list.sort((a, b) => a.props.date.localeCompare(b.props.date));
		const amounts = sorted.map((t) => -t.props.amount);
		const med = median(amounts);
		const similar = sorted.filter((t) => Math.abs(-t.props.amount - med) <= med * 0.2);
		if (similar.length < 2) continue;
		const gaps = similar
			.slice(1)
			.map((t, i) => daysBetween((similar[i] as Txn).props.date, t.props.date));
		const gap = median(gaps);
		const c = CADENCES.find((x) => gap >= x.min && gap <= x.max && similar.length >= x.need);
		if (!c) continue;
		// Every gap has to be regular, not only the median one.
		if (gaps.some((g) => g < c.min * 0.8 || g > c.max * 1.3)) continue;
		const last = similar.at(-1) as Txn;
		// A subscription with no charge for two periods has ended.
		if (daysBetween(last.props.date, today) > c.days * 2 + 5) continue;
		const prev = similar.at(-2) as Txn;
		out.push({
			merchant,
			cadence: c.cadence,
			amount: -last.props.amount,
			currency: last.props.currency,
			amountHome: last.props.amountHome === null ? null : -last.props.amountHome,
			previousAmount: -prev.props.amount,
			firstSeen: (similar[0] as Txn).props.date,
			lastDate: last.props.date,
			nextDate: addDays(last.props.date, c.days),
			charges: similar.length,
		});
	}
	return out.sort((a, b) => (b.amountHome ?? 0) - (a.amountHome ?? 0));
}

export function subscriptions(ctx: Ctx) {
	return ctx.onto.list<SubscriptionProps>("subscription", { orderBy: "$.amountHome" });
}

/** Monthly cost of a subscription in the home currency. */
export function monthlyCost(s: SubscriptionProps): number {
	const v = s.amountHome ?? 0;
	return s.cadence === "weekly" ? (v * 52) / 12 : s.cadence === "yearly" ? v / 12 : v;
}

// ---------- balances ----------

export interface Balance {
	account: Account;
	value: number;
	day: string;
	home: number | null;
}

export function latestBalances(ctx: Ctx): Balance[] {
	const out: Balance[] = [];
	for (const a of accounts(ctx)) {
		const o = ctx.onto.latest("balance", a.id);
		if (!o || o.value === null) continue;
		out.push({
			account: a,
			value: o.value,
			day: o.day,
			home: toHome(ctx, o.value, a.props.currency, o.day),
		});
	}
	return out;
}

export function recordNetWorth(ctx: Ctx): number | null {
	const bals = latestBalances(ctx);
	if (bals.length === 0) return null;
	const total = bals.reduce((s, b) => s + (b.home ?? 0), 0);
	ctx.onto.observe({
		metric: "networth",
		at: noonOf(ctx.today(), ctx.cfg.owner.timezone),
		value: Math.round(total),
		unit: ctx.cfg.owner.homeCurrency,
		source: "finance",
	});
	return total;
}

/** Monthly spend for the last `n` months, oldest first. */
export function spendTrend(ctx: Ctx, month: string, n: number): { month: string; spent: number }[] {
	return Array.from({ length: n }, (_, i) => prevMonth(month, n - 1 - i)).map((m) => ({
		month: m,
		spent: monthSummary(ctx, m).spent,
	}));
}

export function merchantsFor(
	ctx: Ctx,
	from: string,
	to: string,
): { merchant: string; total: number; count: number }[] {
	const m = new Map<string, { total: number; count: number }>();
	for (const t of txnsBetween(ctx, from, to)) {
		if (!isSpending(t)) continue;
		const v = homeValue(ctx, t);
		if (v === null) continue;
		const cur = m.get(t.props.merchant) ?? { total: 0, count: 0 };
		cur.total -= v;
		cur.count++;
		m.set(t.props.merchant, cur);
	}
	return [...m.entries()]
		.map(([merchant, v]) => ({ merchant, total: Math.round(v.total * 100) / 100, count: v.count }))
		.sort((a, b) => b.total - a.total);
}

export function uncategorizedCount(ctx: Ctx): number {
	return (
		all<{ n: number }>(
			ctx.db,
			"SELECT COUNT(*) n FROM entity WHERE type = 'txn' AND json_extract(props, '$.category') IS NULL",
		)[0]?.n ?? 0
	);
}

export function recentTxns(ctx: Ctx, days: number): Txn[] {
	return txnRows(ctx, "json_extract(props, '$.date') >= ?", addDays(ctx.today(), -days));
}
