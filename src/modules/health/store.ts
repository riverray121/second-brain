import type { Ctx } from "../../core/context.ts";
import { all } from "../../core/db.ts";
import { noonOf } from "../../core/ontology.ts";
import { metricDef, SOURCE_PRIORITY } from "./metrics.ts";

/** Reading and writing health data in the ontology, shared by every connector and view. */

export interface DayValue {
	day: string;
	value: number;
}

/** Writes one day's value of a metric for a source. Re-sending the same day overwrites it. */
export function writeDay(
	ctx: Ctx,
	o: { metric: string; day: string; value: number; source: string; rawId?: number | null },
): void {
	if (!Number.isFinite(o.value)) return;
	ctx.onto.observe({
		metric: o.metric,
		at: noonOf(o.day, ctx.cfg.owner.timezone),
		value: o.value,
		unit: metricDef(o.metric).unit || null,
		source: o.source,
		rawId: o.rawId ?? null,
	});
}

function rank(source: string): number {
	const i = SOURCE_PRIORITY.indexOf(source);
	return i < 0 ? SOURCE_PRIORITY.length : i;
}

/**
 * One value per day for a metric, taking the best source of each day and combining that source's
 * samples by the metric's day rule (nutrition logged per meal sums; weight takes the last).
 */
export function dailyBest(ctx: Ctx, metric: string, from: string, to: string): DayValue[] {
	const rows = all<{ day: string; source: string; at: string; value: number }>(
		ctx.db,
		`SELECT day, source, at, value FROM observation
		 WHERE metric = ? AND day BETWEEN ? AND ? AND value IS NOT NULL ORDER BY day, at`,
		metric,
		from,
		to,
	);
	const agg = metricDef(metric).agg;
	const byDay = new Map<string, Map<string, number[]>>();
	for (const r of rows) {
		let sources = byDay.get(r.day);
		if (!sources) {
			sources = new Map();
			byDay.set(r.day, sources);
		}
		const list = sources.get(r.source) ?? [];
		list.push(r.value);
		sources.set(r.source, list);
	}
	const out: DayValue[] = [];
	for (const [day, sources] of byDay) {
		const best = [...sources.entries()].sort((a, b) => rank(a[0]) - rank(b[0]))[0];
		if (!best) continue;
		out.push({ day, value: combine(best[1], agg) });
	}
	return out;
}

export function combine(values: number[], agg: string): number {
	if (values.length === 0) return Number.NaN;
	switch (agg) {
		case "sum":
			return values.reduce((a, b) => a + b, 0);
		case "avg":
			return values.reduce((a, b) => a + b, 0) / values.length;
		case "min":
			return Math.min(...values);
		case "max":
			return Math.max(...values);
		default:
			return values[values.length - 1] as number;
	}
}

export function mean(values: number[]): number | null {
	const v = values.filter((x) => Number.isFinite(x));
	return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

export interface WorkoutProps {
	[k: string]: unknown;
	start: string;
	end: string | null;
	day: string;
	type: string;
	name: string | null;
	durationMin: number;
	distanceKm: number | null;
	activeKcal: number | null;
	avgHr: number | null;
	maxHr: number | null;
	source: string;
}

/** Stores a workout as an entity and its minutes as an observation dated at its start. */
export function writeWorkout(ctx: Ctx, key: string, w: WorkoutProps, rawId?: number | null): void {
	const e = ctx.onto.upsert({
		type: "workout",
		key,
		title: w.name ?? w.type,
		props: w,
		source: w.source,
	});
	ctx.onto.observe({
		metric: "workout.minutes",
		at: w.start,
		value: w.durationMin,
		unit: "min",
		text: w.type,
		entityId: e.id,
		source: w.source,
		rawId: rawId ?? null,
	});
}

/**
 * Workouts since a day, newest first. The same session recorded by two sources (a run in Apple
 * Health and in Strava) starts within ten minutes of itself; the better source's copy is kept.
 */
export function workoutsSince(ctx: Ctx, from: string): WorkoutProps[] {
	const list = ctx.onto
		.list<WorkoutProps>("workout", {
			since: { path: "$.day", value: from },
			orderBy: "$.start",
			limit: 2000,
		})
		.map((e) => e.props)
		.sort((a, b) => rank(a.source) - rank(b.source));
	const kept: WorkoutProps[] = [];
	for (const w of list) {
		const t = new Date(w.start).getTime();
		if (kept.some((k) => Math.abs(new Date(k.start).getTime() - t) < 10 * 60_000)) continue;
		kept.push(w);
	}
	return kept.sort((a, b) => b.start.localeCompare(a.start));
}

/** "2026-12-09 07:12:00 +0800" (Apple and Health Auto Export) to an ISO instant. */
export function parseAppleDate(s: string): string {
	const m =
		/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?\s*([+-]\d{2}):?(\d{2})?$/.exec(
			s.trim(),
		);
	if (m)
		return new Date(
			`${m[1]}T${m[2]?.length === 5 ? `${m[2]}:00` : m[2]}${m[3]}:${m[4] ?? "00"}`,
		).toISOString();
	const d = new Date(s);
	if (Number.isNaN(d.getTime())) throw new Error(`unreadable date ${s}`);
	return d.toISOString();
}

/** The calendar date a timestamp names in its own offset (the phone's local date). */
export function ownDay(s: string): string {
	const m = /^(\d{4}-\d{2}-\d{2})/.exec(s.trim());
	if (!m?.[1]) throw new Error(`unreadable date ${s}`);
	return m[1];
}
