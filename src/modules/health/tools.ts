import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { addDays } from "../../core/time.ts";
import { tool } from "../../core/tool.ts";
import { bodyModel, labResults } from "./gather.ts";
import { labStatus } from "./labs.ts";
import { metricDef } from "./metrics.ts";
import { dailyBest, mean, workoutsSince } from "./store.ts";

export function healthTools(server: McpServer, ctx: Ctx, connections: () => unknown): void {
	tool(
		server,
		"body_model",
		"The owner's current body model: every system (sleep, heart, activity, body composition, nutrition, labs) with status, latest values, averages, trends, and data gaps.",
		{},
		() => bodyModel(ctx),
	);

	tool(
		server,
		"health_metric",
		"One health metric per day (best source each day) with 7/30/90-day averages. Metric names: sleep.asleep, sleep.deep, sleep.rem, hr.resting, hrv.sdnn, activity.steps, activity.exercise_min, activity.active_kcal, cardio.vo2max, body.weight, body.fat_pct, resp.rate, spo2.avg, bp.systolic, nutrition.kcal, nutrition.protein_g; see `metrics` for all.",
		{ metric: z.string(), days: z.number().int().positive().max(3650).optional() },
		({ metric, days }) => {
			const today = ctx.today();
			const values = dailyBest(ctx, metric, addDays(today, -((days ?? 90) - 1)), today);
			const avg = (n: number) =>
				mean(values.filter((v) => v.day > addDays(today, -n)).map((v) => v.value));
			return { metric, ...metricDef(metric), avg7: avg(7), avg30: avg(30), avg90: avg(90), values };
		},
	);

	tool(
		server,
		"labs",
		"Lab results: the latest value of every biomarker with its status, or one biomarker's full history (name like ldl_cholesterol, hba1c, vitamin_d_25oh).",
		{ name: z.string().optional() },
		({ name }) => {
			const all = labResults(ctx);
			if (name)
				return all
					.filter((r) => r.name === name)
					.map((r) => ({ ...r, status: labStatus(r.name, r.value, r.unit, r.meta) }));
			const latest = new Map<string, (typeof all)[number]>();
			for (const r of all) latest.set(r.name, r);
			return [...latest.values()].map((r) => ({
				...r,
				status: labStatus(r.name, r.value, r.unit, r.meta),
			}));
		},
	);

	tool(
		server,
		"workouts",
		"Workouts in the last N days (default 30), newest first, with duplicates across sources removed.",
		{ days: z.number().int().positive().max(3650).optional() },
		({ days }) => workoutsSince(ctx, addDays(ctx.today(), -(days ?? 30))),
	);

	tool(
		server,
		"health_connect_status",
		"Which health sources are connected, and the exact steps to connect the others.",
		{},
		() => connections(),
	);
}
