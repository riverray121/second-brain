import type { Ctx } from "../../core/context.ts";
import type { DailySeries } from "../../core/module.ts";
import { addDays } from "../../core/time.ts";
import { homeValue, isSpending } from "./analysis.ts";
import { txnsBetween } from "./model.ts";

const GROUPS: [id: string, label: string, categories: string[] | null][] = [
	["spend", "Spending", null],
	["eating_out", "Spending on dining and coffee", ["Dining", "Coffee"]],
	["shopping", "Spending on shopping", ["Shopping"]],
	["rides", "Spending on rides", ["Rides", "Transport"]],
];

/**
 * Spending per day in the home currency, for cross-domain patterns. Days with no spending count as
 * zero, but only inside the span the transactions cover, so a gap in imports is not read as thrift.
 */
export function financeSeries(ctx: Ctx, from: string, to: string): DailySeries[] {
	const txns = txnsBetween(ctx, from, to).filter((t) => isSpending(t) && t.props.amount < 0);
	if (txns.length === 0) return [];
	const days = txns.map((t) => t.props.date).sort();
	const first = days[0] as string;
	const last = days.at(-1) as string;
	return GROUPS.map(([id, label, cats]) => {
		const sums = new Map<string, number>();
		for (const t of txns) {
			if (cats && !cats.includes(t.props.category ?? "")) continue;
			const v = homeValue(ctx, t);
			if (v === null) continue;
			sums.set(t.props.date, (sums.get(t.props.date) ?? 0) - v);
		}
		const points: { day: string; value: number }[] = [];
		for (let d = first; d <= last; d = addDays(d, 1))
			points.push({ day: d, value: sums.get(d) ?? 0 });
		return { id, label, unit: ctx.cfg.owner.homeCurrency, points };
	});
}
