import type { Ctx } from "../../core/context.ts";
import type { DailySeries } from "../../core/module.ts";
import { dailyBest } from "./store.ts";

const OFFERED: [metric: string, id: string, label: string, unit: string][] = [
	["sleep.asleep", "sleep_hours", "Sleep", "h"],
	["hr.resting", "resting_hr", "Resting heart rate", "bpm"],
	["hrv.sdnn", "hrv", "HRV", "ms"],
	["activity.steps", "steps", "Steps", "steps"],
	["activity.active_kcal", "active_kcal", "Active energy", "kcal"],
	["body.weight", "weight", "Weight", "kg"],
];

/** The body's daily series for cross-domain patterns, each day from its best source. */
export function healthSeries(ctx: Ctx, from: string, to: string): DailySeries[] {
	return OFFERED.map(([metric, id, label, unit]) => ({
		id,
		label,
		unit,
		points: dailyBest(ctx, metric, from, to).map((p) => ({ day: p.day, value: p.value })),
	}));
}
