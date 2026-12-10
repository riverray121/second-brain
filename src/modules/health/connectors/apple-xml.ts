import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { Ctx } from "../../../core/context.ts";
import { tx } from "../../../core/db.ts";
import { metricDef, SOURCES } from "../metrics.ts";
import { ownDay, parseAppleDate, type WorkoutProps, writeDay, writeWorkout } from "../store.ts";

/**
 * Apple Health's "Export All Health Data" archive. export.xml can be gigabytes, so it is read as a
 * stream, one line at a time: every Record and Workout opening tag sits on one line.
 *
 * The phone and the watch both record steps and energy; Apple dedupes them by source priority. Here
 * each day takes the largest single-source total, which matches Apple's figure when one device
 * carried the day and never adds the two together.
 */

type Kind = "sum" | "avg" | "last" | "min" | "max";

const TYPES: Record<
	string,
	{ metric: string; kind: Kind; convert?: (v: number, unit: string) => number }
> = {
	HKQuantityTypeIdentifierStepCount: { metric: "activity.steps", kind: "sum" },
	HKQuantityTypeIdentifierActiveEnergyBurned: {
		metric: "activity.active_kcal",
		kind: "sum",
		convert: (v, u) => (u === "kJ" ? v / 4.184 : v),
	},
	HKQuantityTypeIdentifierBasalEnergyBurned: {
		metric: "activity.basal_kcal",
		kind: "sum",
		convert: (v, u) => (u === "kJ" ? v / 4.184 : v),
	},
	HKQuantityTypeIdentifierAppleExerciseTime: { metric: "activity.exercise_min", kind: "sum" },
	HKQuantityTypeIdentifierDistanceWalkingRunning: {
		metric: "activity.distance_km",
		kind: "sum",
		convert: (v, u) => (u === "mi" ? v * 1.609344 : u === "m" ? v / 1000 : v),
	},
	HKQuantityTypeIdentifierFlightsClimbed: { metric: "activity.flights", kind: "sum" },
	HKQuantityTypeIdentifierTimeInDaylight: { metric: "activity.daylight_min", kind: "sum" },
	HKQuantityTypeIdentifierRestingHeartRate: { metric: "hr.resting", kind: "avg" },
	HKQuantityTypeIdentifierWalkingHeartRateAverage: { metric: "hr.walking", kind: "avg" },
	HKQuantityTypeIdentifierHeartRateVariabilitySDNN: { metric: "hrv.sdnn", kind: "avg" },
	HKQuantityTypeIdentifierVO2Max: { metric: "cardio.vo2max", kind: "last" },
	HKQuantityTypeIdentifierBodyMass: {
		metric: "body.weight",
		kind: "last",
		convert: (v, u) => (u === "lb" ? v * 0.45359237 : v),
	},
	HKQuantityTypeIdentifierBodyFatPercentage: {
		metric: "body.fat_pct",
		kind: "last",
		convert: (v) => (v <= 1 ? v * 100 : v),
	},
	HKQuantityTypeIdentifierLeanBodyMass: {
		metric: "body.lean_kg",
		kind: "last",
		convert: (v, u) => (u === "lb" ? v * 0.45359237 : v),
	},
	HKQuantityTypeIdentifierBodyMassIndex: { metric: "body.bmi", kind: "last" },
	HKQuantityTypeIdentifierRespiratoryRate: { metric: "resp.rate", kind: "avg" },
	HKQuantityTypeIdentifierOxygenSaturation: {
		metric: "spo2.avg",
		kind: "avg",
		convert: (v) => (v <= 1 ? v * 100 : v),
	},
	HKQuantityTypeIdentifierBloodPressureSystolic: { metric: "bp.systolic", kind: "avg" },
	HKQuantityTypeIdentifierBloodPressureDiastolic: { metric: "bp.diastolic", kind: "avg" },
	HKQuantityTypeIdentifierBloodGlucose: {
		metric: "glucose.blood",
		kind: "avg",
		convert: (v, u) => (u.startsWith("mmol") ? v * 18.016 : v),
	},
};

const ATTR = /(\w+)="([^"]*)"/g;

function attrs(line: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const m of line.matchAll(ATTR)) out[m[1] as string] = m[2] as string;
	return out;
}

interface Acc {
	sum: number;
	n: number;
	last: number;
	lastAt: string;
	min: number;
	max: number;
}

/** Accumulates export.xml lines into per-day values and workouts. Pure; feed it lines. */
export class AppleAggregator {
	/** metric|day|source -> accumulator */
	private quantities = new Map<string, Acc>();
	/** day|source -> stage hours */
	private sleep = new Map<
		string,
		{ asleep: number; inbed: number; deep: number; rem: number; core: number; awake: number }
	>();
	private workout: {
		a: Record<string, string>;
		stats: Record<string, Record<string, string>>;
	} | null = null;
	readonly workouts: { key: string; props: WorkoutProps }[] = [];
	records = 0;

	line(line: string): void {
		const t = line.trimStart();
		if (this.workout) {
			if (t.startsWith("<WorkoutStatistics ")) {
				const a = attrs(t);
				if (a.type) this.workout.stats[a.type] = a;
				return;
			}
			if (t.startsWith("</Workout>")) {
				this.finishWorkout();
				return;
			}
		}
		if (t.startsWith("<Record ")) {
			this.record(attrs(t));
			return;
		}
		if (t.startsWith("<Workout ")) {
			this.workout = { a: attrs(t), stats: {} };
			if (t.endsWith("/>")) this.finishWorkout();
		}
	}

	private record(a: Record<string, string>): void {
		const type = a.type ?? "";
		if (!a.startDate || !a.endDate) return;
		this.records++;
		if (type === "HKCategoryTypeIdentifierSleepAnalysis") {
			const hours =
				(new Date(parseAppleDate(a.endDate)).getTime() -
					new Date(parseAppleDate(a.startDate)).getTime()) /
				3_600_000;
			if (!(hours > 0) || hours > 24) return;
			const k = `${ownDay(a.endDate)}|${a.sourceName ?? ""}`;
			const s = this.sleep.get(k) ?? { asleep: 0, inbed: 0, deep: 0, rem: 0, core: 0, awake: 0 };
			const v = a.value ?? "";
			if (v.endsWith("InBed")) s.inbed += hours;
			else if (v.endsWith("Awake")) s.awake += hours;
			else if (v.includes("Asleep")) {
				s.asleep += hours;
				if (v.endsWith("Deep")) s.deep += hours;
				else if (v.endsWith("REM")) s.rem += hours;
				else if (v.endsWith("Core")) s.core += hours;
			}
			this.sleep.set(k, s);
			return;
		}
		const def = TYPES[type];
		if (!def) return;
		const raw = Number(a.value);
		if (!Number.isFinite(raw)) return;
		const value = def.convert ? def.convert(raw, a.unit ?? "") : raw;
		const k = `${def.metric}|${ownDay(a.startDate)}|${a.sourceName ?? ""}`;
		const acc = this.quantities.get(k) ?? {
			sum: 0,
			n: 0,
			last: value,
			lastAt: "",
			min: value,
			max: value,
		};
		acc.sum += value;
		acc.n++;
		if (a.startDate >= acc.lastAt) {
			acc.last = value;
			acc.lastAt = a.startDate;
		}
		acc.min = Math.min(acc.min, value);
		acc.max = Math.max(acc.max, value);
		this.quantities.set(k, acc);
	}

	private finishWorkout(): void {
		const w = this.workout;
		this.workout = null;
		const startDate = w?.a.startDate;
		if (!w || !startDate) return;
		const a = w.a;
		const type = (a.workoutActivityType ?? "Workout").replace("HKWorkoutActivityType", "");
		const durRaw = Number(a.duration);
		const durationMin = Number.isFinite(durRaw)
			? a.durationUnit === "s"
				? durRaw / 60
				: a.durationUnit === "hr"
					? durRaw * 60
					: durRaw
			: 0;
		const energyStat = w.stats.HKQuantityTypeIdentifierActiveEnergyBurned;
		const distStat =
			w.stats.HKQuantityTypeIdentifierDistanceWalkingRunning ??
			w.stats.HKQuantityTypeIdentifierDistanceCycling ??
			w.stats.HKQuantityTypeIdentifierDistanceSwimming;
		const hrStat = w.stats.HKQuantityTypeIdentifierHeartRate;
		const energy = Number(a.totalEnergyBurned ?? energyStat?.sum);
		const energyUnit = a.totalEnergyBurnedUnit ?? energyStat?.unit ?? "kcal";
		const dist = Number(a.totalDistance ?? distStat?.sum);
		const distUnit = a.totalDistanceUnit ?? distStat?.unit ?? "km";
		const start = parseAppleDate(startDate);
		this.workouts.push({
			key: `apple-${start}-${type}`,
			props: {
				start,
				end: a.endDate ? parseAppleDate(a.endDate) : null,
				day: ownDay(startDate),
				type,
				name: type.replace(/([a-z])([A-Z])/g, "$1 $2"),
				durationMin: Math.round(durationMin * 10) / 10,
				distanceKm:
					Number.isFinite(dist) && dist > 0
						? distUnit === "mi"
							? dist * 1.609344
							: distUnit === "m"
								? dist / 1000
								: dist
						: null,
				activeKcal:
					Number.isFinite(energy) && energy > 0
						? energyUnit === "kJ"
							? energy / 4.184
							: energy
						: null,
				avgHr: hrStat?.average ? Number(hrStat.average) : null,
				maxHr: hrStat?.maximum ? Number(hrStat.maximum) : null,
				source: SOURCES.apple,
			},
		});
	}

	/** One value per metric and day, from the single source that carried the most of it. */
	days(): { metric: string; day: string; value: number }[] {
		const best = new Map<string, number>();
		const keep = (metric: string, day: string, v: number, prefer: "max" | "first") => {
			const k = `${metric}|${day}`;
			const cur = best.get(k);
			if (cur === undefined || (prefer === "max" && v > cur)) best.set(k, v);
		};
		for (const [k, acc] of this.quantities) {
			const [metric, day] = k.split("|") as [string, string];
			const kind = metricDef(metric).agg;
			const v =
				kind === "sum"
					? acc.sum
					: kind === "avg"
						? acc.sum / acc.n
						: kind === "min"
							? acc.min
							: kind === "max"
								? acc.max
								: acc.last;
			// Sums take the fullest device; other kinds take the first source seen for the day.
			keep(metric, day, v, kind === "sum" ? "max" : "first");
		}
		const sleepBest = new Map<
			string,
			{ asleep: number; inbed: number; deep: number; rem: number; core: number; awake: number }
		>();
		for (const [k, s] of this.sleep) {
			const day = k.split("|")[0] as string;
			const cur = sleepBest.get(day);
			if (!cur || s.asleep > cur.asleep) sleepBest.set(day, s);
		}
		const out = [...best.entries()].map(([k, value]) => {
			const [metric, day] = k.split("|") as [string, string];
			return { metric, day, value };
		});
		for (const [day, s] of sleepBest) {
			if (s.asleep > 0) out.push({ metric: "sleep.asleep", day, value: s.asleep });
			if (s.inbed > 0) out.push({ metric: "sleep.inbed", day, value: s.inbed });
			if (s.deep > 0) out.push({ metric: "sleep.deep", day, value: s.deep });
			if (s.rem > 0) out.push({ metric: "sleep.rem", day, value: s.rem });
			if (s.core > 0) out.push({ metric: "sleep.core", day, value: s.core });
			if (s.awake > 0) out.push({ metric: "sleep.awake", day, value: s.awake });
		}
		return out;
	}
}

function lines(stream: Readable): AsyncIterable<string> {
	return createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
}

/** Streams export.xml out of the zip (or reads a bare export.xml) into an aggregator. */
export async function readAppleExport(path: string): Promise<AppleAggregator> {
	const agg = new AppleAggregator();
	if (path.toLowerCase().endsWith(".xml")) {
		for await (const l of lines(createReadStream(path, "utf8"))) agg.line(l);
		return agg;
	}
	const child = spawn("unzip", ["-p", path, "apple_health_export/export.xml"], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (d) => {
		stderr += d;
	});
	const done = new Promise<number>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (c) => resolve(c ?? -1));
	});
	child.stdout.setEncoding("utf8");
	for await (const l of lines(child.stdout)) agg.line(l);
	const code = await done;
	if (code !== 0) throw new Error(`unzip exited ${code}: ${stderr.slice(0, 300)}`);
	if (agg.records === 0)
		throw new Error("the archive has no apple_health_export/export.xml records");
	return agg;
}

/** Writes an aggregated export. The vault file is the raw layer; `rebuild` reads it again. */
export function applyApple(ctx: Ctx, agg: AppleAggregator): { days: number; workouts: number } {
	const days = agg.days();
	tx(ctx.db, () => {
		for (const d of days) writeDay(ctx, { ...d, source: SOURCES.apple });
		for (const w of agg.workouts) writeWorkout(ctx, w.key, w.props);
	});
	return { days: new Set(days.map((d) => d.day)).size, workouts: agg.workouts.length };
}
