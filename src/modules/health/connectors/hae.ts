import { createHash } from "node:crypto";
import type { Ctx } from "../../../core/context.ts";
import { tx } from "../../../core/db.ts";
import { metricDef, SOURCES } from "../metrics.ts";
import {
	combine,
	ownDay,
	parseAppleDate,
	type WorkoutProps,
	writeDay,
	writeWorkout,
} from "../store.ts";

/**
 * Health Auto Export (iOS) JSON: `{ data: { metrics: [...], workouts: [...] } }`. The app sends it
 * to the webhook or saves it to iCloud Drive. Its shape varies by version and by its aggregation
 * setting, so every field is read defensively.
 */

interface Sample {
	date?: string;
	qty?: number;
	Avg?: number;
	Min?: number;
	Max?: number;
	avg?: number;
	min?: number;
	max?: number;
	systolic?: number;
	diastolic?: number;
	// sleep_analysis, aggregated
	asleep?: number;
	totalSleep?: number;
	inBed?: number;
	core?: number;
	deep?: number;
	rem?: number;
	awake?: number;
	sleepEnd?: string;
	// sleep_analysis, unaggregated
	startDate?: string;
	endDate?: string;
	value?: string;
}

interface HaeMetric {
	name?: string;
	units?: string;
	data?: Sample[];
}

export interface DayPoint {
	metric: string;
	day: string;
	value: number;
}

export interface Parsed {
	days: DayPoint[];
	workouts: { key: string; props: WorkoutProps }[];
}

/** Health Auto Export metric name -> our metric and a unit converter. */
const MAP: Record<
	string,
	{ metric: string; convert?: (v: number, units: string) => number; field?: "Avg" | "Min" | "Max" }
> = {
	step_count: { metric: "activity.steps" },
	active_energy: { metric: "activity.active_kcal", convert: kcal },
	basal_energy_burned: { metric: "activity.basal_kcal", convert: kcal },
	apple_exercise_time: { metric: "activity.exercise_min" },
	apple_stand_hour: { metric: "activity.stand_hours" },
	walking_running_distance: { metric: "activity.distance_km", convert: km },
	flights_climbed: { metric: "activity.flights" },
	time_in_daylight: { metric: "activity.daylight_min" },
	resting_heart_rate: { metric: "hr.resting" },
	walking_heart_rate_average: { metric: "hr.walking" },
	heart_rate_variability: { metric: "hrv.sdnn" },
	vo2_max: { metric: "cardio.vo2max" },
	weight_body_mass: { metric: "body.weight", convert: kg },
	body_fat_percentage: { metric: "body.fat_pct", convert: pct },
	lean_body_mass: { metric: "body.lean_kg", convert: kg },
	body_mass_index: { metric: "body.bmi" },
	respiratory_rate: { metric: "resp.rate" },
	blood_oxygen_saturation: { metric: "spo2.avg", convert: pct },
	blood_glucose: { metric: "glucose.blood", convert: glucose },
	mindful_minutes: { metric: "mind.mindful_min" },
};

function kcal(v: number, units: string): number {
	return /kj/i.test(units) ? v / 4.184 : v;
}
function km(v: number, units: string): number {
	return /mi/i.test(units) ? v * 1.609344 : /^m$/i.test(units) ? v / 1000 : v;
}
function kg(v: number, units: string): number {
	return /lb/i.test(units) ? v * 0.45359237 : v;
}
/** Percentages arrive as 0-1 fractions from some versions and 0-100 from others. */
function pct(v: number): number {
	return v <= 1 ? v * 100 : v;
}
function glucose(v: number, units: string): number {
	return /mmol/i.test(units) ? v * 18.016 : v;
}

function num(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function parseHae(payload: unknown): Parsed {
	const data = (payload as { data?: { metrics?: HaeMetric[]; workouts?: unknown[] } })?.data;
	if (!data || (!Array.isArray(data.metrics) && !Array.isArray(data.workouts)))
		throw new Error("not a Health Auto Export payload: no data.metrics or data.workouts");
	const buckets = new Map<string, number[]>();
	const put = (metric: string, day: string, value: number | null) => {
		if (value === null || !Number.isFinite(value)) return;
		const k = `${metric}|${day}`;
		const list = buckets.get(k) ?? [];
		list.push(value);
		buckets.set(k, list);
	};

	for (const m of data.metrics ?? []) {
		const name = m.name ?? "";
		const units = m.units ?? "";
		for (const s of m.data ?? []) {
			if (name === "sleep_analysis") {
				sleep(s, put);
				continue;
			}
			if (!s.date) continue;
			const day = ownDay(s.date);
			if (name === "heart_rate") {
				put("hr.avg", day, num(s.Avg ?? s.avg));
				put("hr.min", day, num(s.Min ?? s.min));
				put("hr.max", day, num(s.Max ?? s.max));
				continue;
			}
			if (name === "blood_pressure") {
				put("bp.systolic", day, num(s.systolic));
				put("bp.diastolic", day, num(s.diastolic));
				continue;
			}
			const map = MAP[name];
			if (!map) continue;
			const raw = num(s.qty) ?? num(s.Avg ?? s.avg);
			if (raw === null) continue;
			put(map.metric, day, map.convert ? map.convert(raw, units) : raw);
		}
	}

	const days: DayPoint[] = [];
	for (const [k, values] of buckets) {
		const [metric, day] = k.split("|") as [string, string];
		days.push({ metric, day, value: combine(values, metricDef(metric).agg) });
	}
	return { days, workouts: (data.workouts ?? []).flatMap((w) => workout(w)) };
}

/**
 * Aggregated sleep has one row per night with stage totals in hours. Unaggregated sleep has one
 * row per stage interval; each interval counts toward the day it ends (the wake day).
 */
function sleep(s: Sample, put: (metric: string, day: string, v: number | null) => void): void {
	if (s.value && s.startDate && s.endDate) {
		const hours =
			num(s.qty) ??
			(new Date(parseAppleDate(s.endDate)).getTime() -
				new Date(parseAppleDate(s.startDate)).getTime()) /
				3_600_000;
		const day = ownDay(s.endDate);
		const stage = s.value.toLowerCase();
		if (stage.includes("in bed")) put("sleep.inbed", day, hours);
		else if (stage.includes("awake")) put("sleep.awake", day, hours);
		else {
			put("sleep.asleep", day, hours);
			if (stage.includes("deep")) put("sleep.deep", day, hours);
			else if (stage.includes("rem")) put("sleep.rem", day, hours);
			else if (stage.includes("core")) put("sleep.core", day, hours);
		}
		return;
	}
	const when = s.sleepEnd ?? s.date;
	if (!when) return;
	const day = ownDay(when);
	const staged = (num(s.core) ?? 0) + (num(s.deep) ?? 0) + (num(s.rem) ?? 0);
	const asleep = num(s.totalSleep) ?? (num(s.asleep) || null) ?? (staged || null);
	put("sleep.asleep", day, asleep);
	put("sleep.inbed", day, num(s.inBed) || null);
	put("sleep.deep", day, num(s.deep));
	put("sleep.rem", day, num(s.rem));
	put("sleep.core", day, num(s.core));
	put("sleep.awake", day, num(s.awake));
}

function qtyOf(v: unknown): { qty: number; units: string } | null {
	if (typeof v === "number") return { qty: v, units: "" };
	if (v && typeof v === "object") {
		const o = v as { qty?: unknown; units?: unknown };
		if (typeof o.qty === "number")
			return { qty: o.qty, units: typeof o.units === "string" ? o.units : "" };
	}
	return null;
}

function workout(w: unknown): { key: string; props: WorkoutProps }[] {
	const o = w as Record<string, unknown>;
	const start = typeof o.start === "string" ? o.start : null;
	if (!start) return [];
	const end = typeof o.end === "string" ? o.end : null;
	const startIso = parseAppleDate(start);
	const endIso = end ? parseAppleDate(end) : null;
	const durSec =
		typeof o.duration === "number"
			? o.duration
			: endIso
				? (new Date(endIso).getTime() - new Date(startIso).getTime()) / 1000
				: 0;
	const energy = qtyOf(o.activeEnergyBurned ?? o.activeEnergy);
	const dist = qtyOf(o.distance);
	const avgHr = qtyOf(o.avgHeartRate ?? (o.heartRate as { avg?: unknown } | undefined)?.avg);
	const maxHr = qtyOf(o.maxHeartRate ?? (o.heartRate as { max?: unknown } | undefined)?.max);
	const name = typeof o.name === "string" ? o.name : "Workout";
	const id =
		typeof o.id === "string"
			? o.id
			: createHash("sha1").update(`${name}${startIso}`).digest("hex").slice(0, 16);
	return [
		{
			key: `hae-${id}`,
			props: {
				start: startIso,
				end: endIso,
				day: ownDay(start),
				type: name,
				name,
				durationMin: Math.round((durSec / 60) * 10) / 10,
				distanceKm: dist ? km(dist.qty, dist.units) : null,
				activeKcal: energy ? kcal(energy.qty, energy.units) : null,
				avgHr: avgHr?.qty ?? null,
				maxHr: maxHr?.qty ?? null,
				source: SOURCES.hae,
			},
		},
	];
}

/** Stores the payload in the raw layer and writes what it holds. */
export function importHae(
	ctx: Ctx,
	payload: unknown,
): { days: number; workouts: number; rawId: number } {
	const parsed = parseHae(payload);
	const text = JSON.stringify(payload);
	const { id } = ctx.raw.put(
		SOURCES.hae,
		"payload",
		createHash("sha256").update(text).digest("hex"),
		payload,
	);
	applyHae(ctx, parsed, id);
	return {
		days: new Set(parsed.days.map((d) => d.day)).size,
		workouts: parsed.workouts.length,
		rawId: id,
	};
}

export function applyHae(ctx: Ctx, parsed: Parsed, rawId: number): void {
	tx(ctx.db, () => {
		for (const d of parsed.days) writeDay(ctx, { ...d, source: SOURCES.hae, rawId });
		for (const w of parsed.workouts) writeWorkout(ctx, w.key, w.props, rawId);
	});
}
