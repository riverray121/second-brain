import type { Ctx } from "../../core/context.ts";
import { all, run } from "../../core/db.ts";
import { getMe } from "../../core/me.ts";
import { type Entity, noonOf } from "../../core/ontology.ts";
import { addDays, localDay } from "../../core/time.ts";
import {
	type Item,
	type MealEstimate,
	mealConfidence,
	metricOf,
	NUTRIENTS,
	type NutrientKey,
	type Targets,
	type Totals,
	targets,
	totalsOf,
} from "./nutrition.ts";

export const SOURCE = "food";

export interface MealProps extends Record<string, unknown> {
	at: string;
	day: string;
	mealType: MealEstimate["mealType"];
	description: string;
	items: Item[];
	micros: MealEstimate["micros"];
	totals: Totals;
	confidence: "low" | "medium" | "high";
	notes: string;
	docId: string | null;
	ownerText: string | null;
}

export type Meal = Entity<MealProps>;

/** ISO instant of a local HH:MM on a local day. */
export function localToIso(day: string, hhmm: string, tz: string): string {
	const [h, m] = hhmm.split(":").map(Number);
	const minutes = (h ?? 12) * 60 + (m ?? 0);
	return new Date(new Date(noonOf(day, tz)).getTime() + (minutes - 720) * 60_000).toISOString();
}

/** Stores a meal and its per-nutrient observations. The same key overwrites the meal in place. */
export function saveMeal(
	ctx: Ctx,
	input: {
		key: string;
		at: string;
		estimate: MealEstimate;
		docId: string | null;
		ownerText: string | null;
	},
): Meal {
	const { estimate } = input;
	const totals = totalsOf(estimate);
	const id = `meal:${input.key}`;
	run(ctx.db, "DELETE FROM observation WHERE entity_id = ? AND source = ?", id, SOURCE);
	const meal = ctx.onto.upsert<MealProps>({
		type: "meal",
		key: input.key,
		title: estimate.description,
		source: SOURCE,
		props: {
			at: input.at,
			day: localDay(input.at, ctx.cfg.owner.timezone),
			mealType: estimate.mealType,
			description: estimate.description,
			items: estimate.items,
			micros: estimate.micros,
			totals,
			confidence: mealConfidence(estimate.items),
			notes: estimate.notes,
			docId: input.docId,
			ownerText: input.ownerText,
		},
	});
	for (const [k, v] of Object.entries(totals)) {
		const unit = NUTRIENTS.find((x) => x.key === k)?.unit ?? null;
		ctx.onto.observe({
			metric: metricOf(k as NutrientKey),
			at: input.at,
			value: v,
			unit,
			entityId: id,
			source: SOURCE,
		});
	}
	if (input.docId) ctx.onto.link(id, "from", `document:${input.docId}`);
	return meal;
}

export function mealsOn(ctx: Ctx, day: string): Meal[] {
	return ctx.onto
		.list<MealProps>("meal", { where: { "$.day": day }, orderBy: "$.at", desc: false })
		.filter((m) => m.source === SOURCE);
}

/** Sum of every nutrient for each day in the range that has a logged meal. */
export function dailyTotals(ctx: Ctx, from: string, to: string): Map<string, Totals> {
	const out = new Map<string, Totals>();
	const rows = all<{ metric: string; day: string; v: number }>(
		ctx.db,
		`SELECT metric, day, SUM(value) v FROM observation WHERE metric LIKE 'nutrition.%' AND source = ?
		 AND day BETWEEN ? AND ? GROUP BY metric, day`,
		SOURCE,
		from,
		to,
	);
	for (const r of rows) {
		const t = out.get(r.day) ?? {};
		t[r.metric.slice("nutrition.".length) as NutrientKey] = Math.round(r.v * 10) / 10;
		out.set(r.day, t);
	}
	return out;
}

export function currentTargets(ctx: Ctx, today: string): Targets {
	const weight = ctx.onto.latest("body.weight")?.value ?? null;
	const active = ctx.onto.daily(
		"activity.active_kcal",
		"sum",
		addDays(today, -7),
		addDays(today, -1),
	);
	const avgActive = active.length ? active.reduce((s, d) => s + d.value, 0) / active.length : null;
	return targets(getMe(ctx.onto), today, weight, avgActive);
}
