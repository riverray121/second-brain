import type { Ctx } from "../../core/context.ts";
import type { DailySeries } from "../../core/module.ts";
import { localParts } from "../../core/time.ts";
import { dailyTotals, type MealProps } from "./store.ts";

/** Food's daily series for cross-domain patterns: totals, and how late the last meal was. */
export function foodSeries(ctx: Ctx, from: string, to: string): DailySeries[] {
	const totals = [...dailyTotals(ctx, from, to).entries()];
	const pick = (key: "kcal" | "protein_g" | "sugar_g") =>
		totals
			.filter(([, t]) => t[key] !== undefined)
			.map(([day, t]) => ({ day, value: t[key] as number }));
	const lastMeal = new Map<string, number>();
	for (const m of ctx.onto.list<MealProps>("meal", { since: { path: "$.day", value: from } })) {
		if (m.props.day > to) continue;
		const p = localParts(new Date(m.props.at), ctx.cfg.owner.timezone);
		// Meals after midnight but before 4:00 belong to the evening before.
		const hour = p.hour < 4 ? p.hour + 24 + p.minute / 60 : p.hour + p.minute / 60;
		lastMeal.set(m.props.day, Math.max(lastMeal.get(m.props.day) ?? 0, hour));
	}
	return [
		{ id: "kcal", label: "Calories eaten", unit: "kcal", points: pick("kcal") },
		{ id: "protein", label: "Protein eaten", unit: "g", points: pick("protein_g") },
		{ id: "sugar", label: "Sugar eaten", unit: "g", points: pick("sugar_g") },
		{
			id: "last_meal_hour",
			label: "Time of the last meal",
			unit: "hour of day",
			points: [...lastMeal.entries()].map(([day, value]) => ({ day, value })),
		},
	];
}
