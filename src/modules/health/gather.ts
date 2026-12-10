import type { Ctx } from "../../core/context.ts";
import { all, json } from "../../core/db.ts";
import { getMe } from "../../core/me.ts";
import { addDays } from "../../core/time.ts";
import type { LabMeta } from "./labs.ts";
import { METRICS } from "./metrics.ts";
import { type BodyModel, computeModel, type LabResult, type ModelInput } from "./model.ts";
import { dailyBest, workoutsSince } from "./store.ts";

/** Reads everything the body model needs from the ontology. */
export function gatherInput(ctx: Ctx): ModelInput {
	const today = ctx.today();
	const from = addDays(today, -120);
	const series: ModelInput["series"] = {};
	for (const metric of Object.keys(METRICS)) {
		const v = dailyBest(ctx, metric, from, today);
		if (v.length) series[metric] = v;
	}
	// Weight and labs keep their last value however old; a year-old weight still beats none.
	for (const metric of ["body.weight", "body.fat_pct", "cardio.vo2max"]) {
		if (!series[metric]?.length) {
			const v = dailyBest(ctx, metric, "0000-01-01", today);
			if (v.length) series[metric] = v.slice(-30);
		}
	}
	const loggedFoodDays = new Set(
		all<{ day: string }>(
			ctx.db,
			"SELECT day FROM observation WHERE metric = 'nutrition.kcal' AND day >= ? GROUP BY day HAVING COUNT(*) >= 2",
			from,
		).map((r) => r.day),
	);
	return {
		today,
		me: getMe(ctx.onto),
		series,
		loggedFoodDays,
		labs: labResults(ctx),
		workouts: workoutsSince(ctx, addDays(today, -90)),
	};
}

export function labResults(ctx: Ctx): LabResult[] {
	return all<{
		metric: string;
		day: string;
		value: number;
		unit: string | null;
		meta: string | null;
	}>(
		ctx.db,
		"SELECT metric, day, value, unit, meta FROM observation WHERE metric LIKE 'lab.%' AND value IS NOT NULL ORDER BY day",
	).map((r) => ({
		name: r.metric.slice(4),
		day: r.day,
		value: r.value,
		unit: r.unit,
		meta: json<LabMeta | null>(r.meta, null),
	}));
}

export function bodyModel(ctx: Ctx): BodyModel {
	return computeModel(gatherInput(ctx));
}

/** Recomputes the model and stores it as `body:me`, the snapshot agents and the digest read. */
export function storeModel(ctx: Ctx): BodyModel {
	const model = bodyModel(ctx);
	ctx.onto.upsert({
		type: "body",
		key: "me",
		title: "Body model",
		props: { ...model },
		source: "health.model",
	});
	return model;
}
