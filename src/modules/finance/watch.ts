import type { Ctx } from "../../core/context.ts";
import { secret } from "../../core/env.ts";
import { addDays, daysBetween } from "../../core/time.ts";
import { money } from "../../ui/kit.ts";
import {
	budgets,
	detectSubscriptions,
	homeValue,
	isSpending,
	latestBalances,
	monthSummary,
	recentTxns,
	type SubscriptionProps,
	uncategorizedCount,
} from "./analysis.ts";
import { daysInMonth, monthOf, slug, txnRows } from "./model.ts";

/**
 * Findings about money. Few and keyed; each is resolved when its condition clears.
 * Thresholds are in the home currency.
 */
const LARGE_CHARGE = 500;
const URGENT_CHARGE = 1500;
const LOW_BALANCE = 300;
const UNCATEGORIZED_BACKLOG = 25;

/** Rewrites `subscription` entities from the last 13 months; returns new ones and price rises. */
export function refreshSubscriptions(ctx: Ctx): {
	added: SubscriptionProps[];
	raised: SubscriptionProps[];
} {
	const today = ctx.today();
	const detected = detectSubscriptions(recentTxns(ctx, 400), today);
	const existing = new Map(ctx.onto.list<SubscriptionProps>("subscription").map((s) => [s.key, s]));
	const added: SubscriptionProps[] = [];
	const raised: SubscriptionProps[] = [];
	const keep = new Set<string>();
	for (const s of detected) {
		const key = slug(s.merchant);
		keep.add(key);
		const before = existing.get(key);
		if (!before && daysBetween(s.firstSeen, today) <= 75) added.push(s);
		if (
			s.previousAmount !== null &&
			s.amount > s.previousAmount * 1.02 &&
			daysBetween(s.lastDate, today) <= 40
		)
			raised.push(s);
		ctx.onto.upsert<SubscriptionProps>({
			type: "subscription",
			key,
			title: s.merchant,
			props: s,
			source: "finance",
		});
	}
	for (const [key] of existing) if (!keep.has(key)) ctx.onto.remove(`subscription:${key}`);
	return { added, raised };
}

export function watch(ctx: Ctx): string {
	const home = ctx.cfg.owner.homeCurrency;
	const today = ctx.today();
	const month = monthOf(today);
	const raised = new Set<string>();
	const raise = (i: Parameters<Ctx["insights"]["raise"]>[0]) => {
		raised.add(i.key);
		ctx.insights.raise(i);
	};

	// Projected overspend, from the end of the first week.
	const dayOfMonth = Number(today.slice(8, 10));
	if (dayOfMonth >= 8) {
		const sum = monthSummary(ctx, month);
		for (const b of budgets(ctx, month)) {
			const spent = sum.byCategory[b.category] ?? 0;
			const projected = (spent / dayOfMonth) * daysInMonth(month);
			if (spent > 50 && projected > b.monthly * 1.15) {
				raise({
					key: `finance.overspend.${month}.${slug(b.category)}`,
					module: "finance",
					level: "digest",
					title: `${b.category} is on track for ${money(projected, home)} this month`,
					body: `${money(spent, home)} spent so far against a ${b.source === "owner" ? "budget" : "typical month"} of ${money(b.monthly, home)}.`,
					suggestions: [
						{
							label: "See transactions",
							href: `/finance/transactions?month=${month}&category=${encodeURIComponent(b.category)}`,
						},
					],
				});
			}
		}
	}

	// Large and duplicate charges in the last few days.
	const recent = recentTxns(ctx, 7).filter((t) => t.props.amount < 0 && isSpending(t));
	for (const t of recent) {
		const v = -(homeValue(ctx, t) ?? 0);
		if (v >= LARGE_CHARGE && daysBetween(t.props.date, today) <= 3) {
			raise({
				key: `finance.large.${t.key}`,
				module: "finance",
				level: v >= URGENT_CHARGE ? "urgent" : "digest",
				title: `${money(v, home)} at ${t.props.merchant}`,
				body: `On ${t.props.date}${t.props.currency !== home ? ` (${t.props.amount} ${t.props.currency})` : ""}. If you do not recognize it, call the card issuer.`,
				suggestions: [{ label: "Open transactions", href: "/finance/transactions" }],
			});
		}
	}
	const seen = new Map<string, string>();
	for (const t of recent) {
		const sig = `${t.props.merchant}|${t.props.amount}|${t.props.date}|${t.props.account}`;
		const first = seen.get(sig);
		if (!first) {
			seen.set(sig, t.key);
			continue;
		}
		const v = -(homeValue(ctx, t) ?? 0);
		raise({
			key: `finance.duplicate.${first}`,
			module: "finance",
			level: v >= 200 ? "urgent" : "digest",
			title: `Possible double charge: ${t.props.merchant}`,
			body: `Two charges of ${money(v, home)} on ${t.props.date} on the same account. Check whether both are real.`,
		});
	}

	// Subscriptions.
	const subs = refreshSubscriptions(ctx);
	for (const s of subs.added) {
		raise({
			key: `finance.subscription-new.${slug(s.merchant)}`,
			module: "finance",
			level: "digest",
			title: `New recurring charge: ${s.merchant}`,
			body: `${money(s.amountHome ?? s.amount, s.amountHome === null ? s.currency : home, { cents: true })} ${s.cadence}, since ${s.firstSeen}. Next around ${s.nextDate}.`,
		});
	}
	for (const s of subs.raised) {
		raise({
			key: `finance.subscription-raise.${slug(s.merchant)}.${s.lastDate.slice(0, 7)}`,
			module: "finance",
			level: "digest",
			title: `${s.merchant} went up`,
			body: `From ${s.previousAmount} to ${s.amount} ${s.currency} per ${s.cadence.replace("ly", "")}.`,
		});
	}

	// Fees and interest this month.
	const fees = txnRows(
		ctx,
		"json_extract(props, '$.category') = 'Fees & interest' AND json_extract(props, '$.date') >= ? AND json_extract(props, '$.amount') < 0",
		addDays(today, -30),
	);
	if (fees.length) {
		const total = fees.reduce((s, t) => s - (homeValue(ctx, t) ?? 0), 0);
		raise({
			key: `finance.fees.${month}`,
			module: "finance",
			level: "digest",
			title: `${money(total, home, { cents: true })} in fees and interest this month`,
			body: fees
				.slice(0, 5)
				.map((t) => `${t.props.merchant} ${t.props.amount} ${t.props.currency} on ${t.props.date}`)
				.join("; "),
		});
	}

	// Low checking balance.
	for (const b of latestBalances(ctx)) {
		if (b.account.props.type !== "checking" || b.home === null) continue;
		const key = `finance.low-balance.${b.account.key}`;
		if (b.home < LOW_BALANCE && daysBetween(b.day, today) <= 3) {
			raise({
				key,
				module: "finance",
				level: "urgent",
				title: `${b.account.title} is down to ${money(b.home, home)}`,
				body: `Balance on ${b.day}. Upcoming charges could overdraw it.`,
			});
		}
	}

	// Uncategorized backlog.
	const backlog = uncategorizedCount(ctx);
	if (backlog > UNCATEGORIZED_BACKLOG) {
		raise({
			key: "finance.uncategorized",
			module: "finance",
			level: "info",
			title: `${backlog} transactions without a category`,
			body: "They wait for the categorizer; tap one on the transactions page to teach it a merchant.",
			suggestions: [{ label: "Review", href: "/finance/transactions?category=none" }],
		});
	}

	// Stale bank connection.
	if (secret("SIMPLEFIN_ACCESS_URL")) {
		const last = ctx.kv.get<number>("finance.simplefin.lastSync", 0);
		const errors = ctx.kv.get<string[]>("finance.simplefin.errors", []);
		if (Date.now() - last > 3 * 86_400_000 || errors.length) {
			raise({
				key: "finance.simplefin-stale",
				module: "finance",
				level: "info",
				title: "Bank feed needs attention",
				body: errors.length ? errors.join(" ") : "No successful SimpleFIN sync in three days.",
				suggestions: [{ label: "Connections", href: "/connections" }],
			});
		}
	}

	// Findings whose condition cleared. Large charges and new subscriptions stay as history.
	for (const prefix of [
		`finance.overspend.${month}.`,
		"finance.low-balance.",
		"finance.uncategorized",
		"finance.simplefin-stale",
	]) {
		ctx.insights.resolveMissing(prefix, raised);
	}
	return raised.size ? `${raised.size} finding(s) current` : "nothing to flag";
}
