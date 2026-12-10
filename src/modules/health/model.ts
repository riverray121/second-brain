import type { Tone } from "../../core/module.ts";
import { addDays, ageOn, daysBetween } from "../../core/time.ts";
import {
	BIOMARKERS,
	type LabMeta,
	type LabStatus,
	labStatus,
	PANEL_TITLES,
	type Panel,
	panelOf,
} from "./labs.ts";
import { labLabel, metricDef } from "./metrics.ts";
import { type DayValue, mean, type WorkoutProps } from "./store.ts";

/**
 * The body model: a pure function from the owner's data to a structured, dated picture of each body
 * system. It states what is known, how fresh it is, and what data would fill each gap. It never
 * diagnoses; statuses compare values with published population thresholds named below.
 */

export type Status = "good" | "watch" | "alert" | "unknown";

/** Adults need 7 or more hours (AASM and Sleep Research Society consensus, 2015). */
const SLEEP_GOOD_H = 7;
/** Under 6 hours is consistently linked to worse cardiometabolic outcomes. */
const SLEEP_ALERT_H = 6;
/** Resting heart rate over 80 bpm is associated with higher all-cause mortality; 70 to 80 is the watch band. */
const RHR_WATCH = 70;
const RHR_ALERT = 80;
/** A rise of more than 5 bpm over one's own 60-day baseline often precedes illness or overreaching. */
const RHR_RISE = 5;
/** HRV down more than 20% from one's own baseline signals poor recovery. */
const HRV_DROP = 0.2;
/** Mortality benefit of daily steps levels off around 7,000 to 10,000 (Paluch et al., Lancet Public Health 2022). */
const STEPS_GOOD = 7000;
const STEPS_ALERT = 4000;
/** WHO: at least 150 minutes of moderate activity a week. */
const EXERCISE_GOOD_MIN = 150;
const EXERCISE_ALERT_MIN = 75;
/** WHO BMI bands. */
const BMI_GOOD: [number, number] = [18.5, 25];
const BMI_WATCH: [number, number] = [17, 30];
/** Protein: 0.8 g/kg prevents deficiency; 1.2 to 1.6 g/kg supports muscle in active adults (ISSN, ACSM). */
const PROTEIN_GOOD_G_PER_KG = 1.2;
const PROTEIN_ALERT_G_PER_KG = 0.8;
/** Fiber: 25 to 38 g a day (Institute of Medicine). */
const FIBER_GOOD_G = 25;
const FIBER_ALERT_G = 15;
/** Sodium: under 2,300 mg a day (Dietary Guidelines for Americans). */
const SODIUM_HIGH_MG = 2300;
/** Lab panels older than a year no longer describe the body well; a yearly panel is the usual cadence. */
const LABS_STALE_DAYS = 365;
/** Sleep or heart data older than this is not "current". */
const DEVICE_STALE_DAYS = 3;

export interface MetricState {
	metric: string;
	label: string;
	unit: string;
	latest: DayValue | null;
	avg7: number | null;
	avg30: number | null;
	avg90: number | null;
	trend: "up" | "down" | "flat" | null;
	status: Status;
	note: string | null;
}

export interface LabResult {
	name: string;
	day: string;
	value: number;
	unit: string | null;
	meta: LabMeta | null;
}

export interface LabState {
	name: string;
	label: string;
	panel: Panel;
	latest: LabResult;
	previous: LabResult | null;
	status: LabStatus;
	history: { day: string; value: number }[];
}

export interface SystemState {
	id: string;
	title: string;
	status: Status;
	headline: string;
	metrics: MetricState[];
	labs?: LabState[];
	gap: string | null;
	freshDay: string | null;
}

export interface BodyModel {
	asOf: string;
	age: number | null;
	sex: "male" | "female" | null;
	heightCm: number | null;
	weightKg: number | null;
	bmi: number | null;
	bmrKcal: number | null;
	tdeeKcal: number | null;
	summary: string;
	systems: SystemState[];
	coverage: { known: number; total: number };
}

export interface ModelInput {
	today: string;
	me: { birthDate?: string; sex?: "male" | "female"; heightCm?: number };
	/** Best-source day values per metric, oldest first, covering at least 120 days. */
	series: Record<string, DayValue[]>;
	/** Days on which at least two meals were logged. */
	loggedFoodDays: Set<string>;
	labs: LabResult[];
	workouts: WorkoutProps[];
}

const RANK: Record<Status, number> = { unknown: 0, good: 1, watch: 2, alert: 3 };

export function worst(list: Status[]): Status {
	return list.reduce<Status>((a, b) => (RANK[b] > RANK[a] ? b : a), "unknown");
}

export const toneOf = (s: Status): Tone => (s === "unknown" ? "neutral" : s);

function windowAvg(values: DayValue[], today: string, days: number, endOffset = 0): number | null {
	const to = addDays(today, -endOffset);
	const from = addDays(to, -(days - 1));
	return mean(values.filter((v) => v.day >= from && v.day <= to).map((v) => v.value));
}

function state(
	metric: string,
	values: DayValue[],
	today: string,
	status: Status = "unknown",
	note: string | null = null,
): MetricState {
	const def = metricDef(metric);
	const avg7 = windowAvg(values, today, 7);
	const prior = windowAvg(values, today, 30, 7);
	let trend: MetricState["trend"] = null;
	if (avg7 !== null && prior !== null && prior !== 0) {
		const rel = (avg7 - prior) / Math.abs(prior);
		trend = rel > 0.05 ? "up" : rel < -0.05 ? "down" : "flat";
	}
	return {
		metric,
		label: def.label,
		unit: def.unit,
		latest: values.at(-1) ?? null,
		avg7,
		avg30: windowAvg(values, today, 30),
		avg90: windowAvg(values, today, 90),
		trend,
		status,
		note,
	};
}

const band = (v: number, goodMin: number, alertBelow: number): Status =>
	v >= goodMin ? "good" : v >= alertBelow ? "watch" : "alert";

function fmtH(h: number): string {
	const m = Math.round(h * 60);
	return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function fresh(values: DayValue[], today: string): boolean {
	const last = values.at(-1);
	return Boolean(last && daysBetween(last.day, today) <= DEVICE_STALE_DAYS);
}

function sleepSystem(i: ModelInput): SystemState {
	const s = i.series["sleep.asleep"] ?? [];
	if (s.length === 0)
		return {
			id: "sleep",
			title: "Sleep",
			status: "unknown",
			headline: "No sleep data",
			metrics: [],
			gap: "Connect Apple Health through Health Auto Export, or an Oura ring, to track sleep.",
			freshDay: null,
		};
	const asleep = state("sleep.asleep", s, i.today);
	const avg = asleep.avg7;
	asleep.status =
		avg === null
			? "unknown"
			: avg >= SLEEP_GOOD_H
				? "good"
				: avg >= SLEEP_ALERT_H
					? "watch"
					: "alert";
	const metrics = [
		asleep,
		...["sleep.deep", "sleep.rem", "sleep.score"]
			.filter((m) => i.series[m]?.length)
			.map((m) => state(m, i.series[m] ?? [], i.today)),
	];
	const isFresh = fresh(s, i.today);
	return {
		id: "sleep",
		title: "Sleep",
		status: isFresh ? asleep.status : "unknown",
		headline: avg === null ? "No sleep this week" : `${fmtH(avg)} a night this week`,
		metrics,
		gap: isFresh ? null : `No sleep data since ${s.at(-1)?.day}. Check that the phone is syncing.`,
		freshDay: s.at(-1)?.day ?? null,
	};
}

function heartSystem(i: ModelInput): SystemState {
	const rhrMetric = i.series["hr.resting"]?.length ? "hr.resting" : "hr.sleep_low";
	const rhrValues = i.series[rhrMetric] ?? [];
	const hrvMetric = i.series["hrv.sdnn"]?.length ? "hrv.sdnn" : "hrv.rmssd";
	const hrvValues = i.series[hrvMetric] ?? [];
	const metrics: MetricState[] = [];
	if (rhrValues.length) {
		const m = state(rhrMetric, rhrValues, i.today);
		const base = windowAvg(rhrValues, i.today, 60, 7);
		const recent = windowAvg(rhrValues, i.today, 5);
		const rising = base !== null && recent !== null && recent - base > RHR_RISE;
		const abs =
			m.avg7 === null
				? "unknown"
				: m.avg7 > RHR_ALERT
					? "alert"
					: m.avg7 > RHR_WATCH
						? "watch"
						: "good";
		m.status = worst([abs, rising ? "watch" : "unknown"]);
		if (rising && base !== null && recent !== null)
			m.note = `${Math.round(recent - base)} bpm above your 60-day baseline of ${Math.round(base)}`;
		metrics.push(m);
	}
	if (hrvValues.length) {
		const m = state(hrvMetric, hrvValues, i.today);
		const base = windowAvg(hrvValues, i.today, 60, 7);
		if (base !== null && m.avg7 !== null) {
			const drop = (base - m.avg7) / base;
			m.status = drop > HRV_DROP ? "watch" : "good";
			if (drop > HRV_DROP)
				m.note = `${Math.round(drop * 100)}% below your baseline of ${Math.round(base)} ms`;
		}
		metrics.push(m);
	}
	const sys = i.series["bp.systolic"] ?? [];
	if (sys.length) {
		const m = state("bp.systolic", sys, i.today);
		const last = m.latest?.value ?? 0;
		// ACC/AHA 2017: under 120 normal, 120 to 129 elevated, 130 or more hypertension.
		m.status = last < 120 ? "good" : last < 130 ? "watch" : "alert";
		metrics.push(m, state("bp.diastolic", i.series["bp.diastolic"] ?? [], i.today));
	}
	if (metrics.length === 0)
		return {
			id: "heart",
			title: "Heart and recovery",
			status: "unknown",
			headline: "No heart data",
			metrics,
			gap: "An Apple Watch, Garmin synced to Apple Health, or Oura gives resting heart rate and HRV.",
			freshDay: null,
		};
	const rhr = metrics.find((m) => m.metric === rhrMetric);
	const freshDay = rhrValues.at(-1)?.day ?? hrvValues.at(-1)?.day ?? null;
	const isFresh = fresh(rhrValues.length ? rhrValues : hrvValues, i.today);
	return {
		id: "heart",
		title: "Heart and recovery",
		status: isFresh ? worst(metrics.map((m) => m.status)) : "unknown",
		headline: rhr?.avg7 ? `Resting ${Math.round(rhr.avg7)} bpm` : "Heart data",
		metrics,
		gap: isFresh
			? sys.length
				? null
				: "Log a blood pressure reading now and then; it is the one heart number a watch cannot give."
			: `No heart data since ${freshDay}.`,
		freshDay,
	};
}

function vo2Good(age: number | null, sex: "male" | "female" | null): number {
	// Near the 50th percentile of the Cooper Institute norms: about 44 at 25 for men, falling ~0.3 a year; women ~15% lower.
	const base = 44 - 0.3 * Math.max(0, (age ?? 30) - 25);
	return sex === "female" ? base * 0.85 : base;
}

function activitySystem(
	i: ModelInput,
	age: number | null,
	sex: "male" | "female" | null,
): SystemState {
	const steps = i.series["activity.steps"] ?? [];
	const ex = i.series["activity.exercise_min"] ?? [];
	const metrics: MetricState[] = [];
	if (steps.length) {
		const m = state("activity.steps", steps, i.today);
		m.status = m.avg7 === null ? "unknown" : band(m.avg7, STEPS_GOOD, STEPS_ALERT);
		metrics.push(m);
	}
	const weekFrom = addDays(i.today, -6);
	const weekWorkouts = i.workouts.filter((w) => w.day >= weekFrom);
	const exWeek = ex.length
		? ex.filter((v) => v.day >= weekFrom).reduce((a, b) => a + b.value, 0)
		: weekWorkouts.length
			? weekWorkouts.reduce((a, w) => a + w.durationMin, 0)
			: null;
	if (exWeek !== null) {
		const m = state("activity.exercise_min", ex, i.today);
		m.status = band(exWeek, EXERCISE_GOOD_MIN, EXERCISE_ALERT_MIN);
		m.note = `${Math.round(exWeek)} min in the last 7 days; ${weekWorkouts.length} workout(s)`;
		metrics.push(m);
	}
	const vo2 = i.series["cardio.vo2max"] ?? [];
	if (vo2.length) {
		const m = state("cardio.vo2max", vo2, i.today);
		const good = vo2Good(age, sex);
		m.status =
			(m.latest?.value ?? 0) >= good
				? "good"
				: (m.latest?.value ?? 0) >= good - 7
					? "watch"
					: "alert";
		metrics.push(m);
	}
	if (metrics.length === 0)
		return {
			id: "activity",
			title: "Activity and fitness",
			status: "unknown",
			headline: "No activity data",
			metrics,
			gap: "Connect Apple Health or Strava to track steps and workouts.",
			freshDay: null,
		};
	const s = metrics.find((m) => m.metric === "activity.steps");
	return {
		id: "activity",
		title: "Activity and fitness",
		status: worst(metrics.map((m) => m.status)),
		headline: s?.avg7
			? `${Math.round(s.avg7).toLocaleString("en-US")} steps a day`
			: `${weekWorkouts.length} workouts this week`,
		metrics,
		gap: vo2.length
			? null
			: "VO2 max, the strongest single fitness predictor of longevity, comes from an Apple Watch or Garmin outdoor walk or run.",
		freshDay: steps.at(-1)?.day ?? null,
	};
}

function bodySystem(i: ModelInput, bmi: number | null, sex: "male" | "female" | null): SystemState {
	const w = i.series["body.weight"] ?? [];
	const fat = i.series["body.fat_pct"] ?? [];
	const metrics: MetricState[] = [];
	if (w.length) {
		const m = state("body.weight", w, i.today);
		if (bmi !== null) {
			m.status =
				bmi >= BMI_GOOD[0] && bmi < BMI_GOOD[1]
					? "good"
					: bmi >= BMI_WATCH[0] && bmi < BMI_WATCH[1]
						? "watch"
						: "alert";
			m.note = `BMI ${bmi.toFixed(1)}`;
		}
		metrics.push(m);
	}
	if (fat.length) {
		const m = state("body.fat_pct", fat, i.today);
		const v = m.latest?.value ?? 0;
		// ACE body fat bands: men 6 to 24% fit to average, women 14 to 31%.
		const [good, watch] = sex === "female" ? [31, 36] : [24, 29];
		m.status = v <= good ? "good" : v <= watch ? "watch" : "alert";
		metrics.push(m);
	}
	for (const extra of ["body.muscle_kg", "body.visceral_fat"])
		if (i.series[extra]?.length) metrics.push(state(extra, i.series[extra] ?? [], i.today));
	if (metrics.length === 0)
		return {
			id: "body",
			title: "Body composition",
			status: "unknown",
			headline: "No weight data",
			metrics,
			gap: "A smart scale synced to Apple Health, or telling me your weight, starts this.",
			freshDay: null,
		};
	const last = w.at(-1);
	const stale = last ? daysBetween(last.day, i.today) > 30 : true;
	return {
		id: "body",
		title: "Body composition",
		status: worst(metrics.map((m) => m.status)),
		headline: last ? `${last.value.toFixed(1)} kg` : "Body data",
		metrics,
		gap: stale
			? `Last weight ${last?.day ?? "never"}. A weekly weigh-in keeps the energy numbers right.`
			: fat.length
				? null
				: "Body fat from a scale or scan makes this much more precise than BMI.",
		freshDay: last?.day ?? null,
	};
}

function nutritionSystem(i: ModelInput, weightKg: number | null, tdee: number | null): SystemState {
	const from = addDays(i.today, -6);
	const days = [...i.loggedFoodDays].filter((d) => d >= from && d <= i.today);
	if (days.length === 0)
		return {
			id: "nutrition",
			title: "Nutrition",
			status: "unknown",
			headline: "No meals logged this week",
			metrics: [],
			gap: "Send a photo of a meal on the Today page; I estimate calories and nutrients.",
			freshDay: null,
		};
	const onLogged = (metric: string) => (i.series[metric] ?? []).filter((v) => days.includes(v.day));
	const avg = (metric: string) => mean(onLogged(metric).map((v) => v.value));
	const metrics: MetricState[] = [];
	const kcal = avg("nutrition.kcal");
	if (kcal !== null) {
		const m = state("nutrition.kcal", onLogged("nutrition.kcal"), i.today);
		m.avg7 = kcal;
		if (tdee) m.note = `${Math.round(kcal)} kcal eaten vs about ${Math.round(tdee)} burned`;
		m.status = "good";
		metrics.push(m);
	}
	const protein = avg("nutrition.protein_g");
	if (protein !== null) {
		const m = state("nutrition.protein_g", onLogged("nutrition.protein_g"), i.today);
		m.avg7 = protein;
		if (weightKg) {
			const perKg = protein / weightKg;
			m.status = band(perKg, PROTEIN_GOOD_G_PER_KG, PROTEIN_ALERT_G_PER_KG);
			m.note = `${perKg.toFixed(1)} g per kg of body weight`;
		}
		metrics.push(m);
	}
	const fiber = avg("nutrition.fiber_g");
	if (fiber !== null) {
		const m = state("nutrition.fiber_g", onLogged("nutrition.fiber_g"), i.today);
		m.avg7 = fiber;
		m.status = band(fiber, FIBER_GOOD_G, FIBER_ALERT_G);
		metrics.push(m);
	}
	const sodium = avg("nutrition.sodium_mg");
	if (sodium !== null) {
		const m = state("nutrition.sodium_mg", onLogged("nutrition.sodium_mg"), i.today);
		m.avg7 = sodium;
		m.status = sodium <= SODIUM_HIGH_MG ? "good" : "watch";
		metrics.push(m);
	}
	return {
		id: "nutrition",
		title: "Nutrition",
		status: worst(metrics.map((m) => m.status)),
		headline:
			kcal !== null ? `${Math.round(kcal).toLocaleString("en-US")} kcal a day` : "Meals logged",
		metrics,
		gap:
			days.length < 4
				? `Meals logged on ${days.length} of the last 7 days; averages firm up with more days.`
				: null,
		freshDay: days.sort().at(-1) ?? null,
	};
}

function labStates(labs: LabResult[]): LabState[] {
	const byName = new Map<string, LabResult[]>();
	for (const r of labs) byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
	const out: LabState[] = [];
	for (const [name, list] of byName) {
		const sorted = list.sort((a, b) => a.day.localeCompare(b.day));
		const latest = sorted.at(-1) as LabResult;
		out.push({
			name,
			label: labLabel(name),
			panel: panelOf(name),
			latest,
			previous: sorted.at(-2) ?? null,
			status: labStatus(name, latest.value, latest.unit, latest.meta),
			history: sorted.map((r) => ({ day: r.day, value: r.value })),
		});
	}
	const order = Object.keys(PANEL_TITLES);
	return out.sort(
		(a, b) => order.indexOf(a.panel) - order.indexOf(b.panel) || a.name.localeCompare(b.name),
	);
}

export const labTone: Record<LabStatus, Status> = {
	normal: "good",
	low: "watch",
	high: "watch",
	critical: "alert",
	unknown: "unknown",
};

function labSystem(i: ModelInput): SystemState {
	const labs = labStates(i.labs);
	if (labs.length === 0)
		return {
			id: "labs",
			title: "Blood and labs",
			status: "unknown",
			headline: "No lab results",
			metrics: [],
			labs,
			gap: "Upload your latest blood test. A yearly panel (lipids, HbA1c, liver, kidney, blood count, vitamin D, TSH) covers the basics.",
			freshDay: null,
		};
	const lastDay = labs
		.map((l) => l.latest.day)
		.sort()
		.at(-1) as string;
	const out = labs.filter((l) => l.status !== "normal" && l.status !== "unknown");
	const age = daysBetween(lastDay, i.today);
	const missing = ["lipids", "glucose", "liver", "kidney", "blood_count"].filter(
		(p) => !labs.some((l) => l.panel === p),
	);
	return {
		id: "labs",
		title: "Blood and labs",
		status: worst(labs.map((l) => labTone[l.status])),
		headline: out.length
			? `${out.length} of ${labs.length} out of range`
			: `${labs.length} results in range`,
		metrics: [],
		labs,
		gap:
			age > LABS_STALE_DAYS
				? `Latest results are from ${lastDay}, over a year old. Time for a new panel.`
				: missing.length
					? `No results yet for: ${missing.map((p) => PANEL_TITLES[p as Panel]).join(", ")}.`
					: null,
		freshDay: lastDay,
	};
}

export function computeModel(i: ModelInput): BodyModel {
	const age = i.me.birthDate ? ageOn(i.me.birthDate, i.today) : null;
	const sex = i.me.sex ?? null;
	const heightCm = i.me.heightCm ?? null;
	const weightKg = i.series["body.weight"]?.at(-1)?.value ?? null;
	const bmi = weightKg && heightCm ? weightKg / (heightCm / 100) ** 2 : null;
	// Mifflin-St Jeor (1990), the most accurate common resting-energy equation for adults.
	const bmr =
		weightKg && heightCm && age !== null && sex
			? 10 * weightKg + 6.25 * heightCm - 5 * age + (sex === "male" ? 5 : -161)
			: null;
	const active = windowAvg(i.series["activity.active_kcal"] ?? [], i.today, 30);
	// With measured active energy: resting + active + 10% for digesting food; otherwise a light-activity factor of 1.4.
	const tdee = bmr === null ? null : active !== null ? bmr * 1.1 + active : bmr * 1.4;
	const systems = [
		sleepSystem(i),
		heartSystem(i),
		activitySystem(i, age, sex),
		bodySystem(i, bmi, sex),
		nutritionSystem(i, weightKg, tdee),
		labSystem(i),
	];
	const known = systems.filter((s) => s.status !== "unknown").length;
	const flagged = systems
		.filter((s) => s.status === "alert" || s.status === "watch")
		.map((s) => s.title.toLowerCase());
	const summary =
		known === 0
			? "Not enough data yet. Connect Apple Health and upload a recent blood test to start the model."
			: flagged.length
				? `Worth attention: ${flagged.join(", ")}. ${known} of ${systems.length} systems have current data.`
				: `Nothing stands out. ${known} of ${systems.length} systems have current data.`;
	return {
		asOf: i.today,
		age,
		sex,
		heightCm,
		weightKg,
		bmi: bmi === null ? null : Math.round(bmi * 10) / 10,
		bmrKcal: bmr === null ? null : Math.round(bmr),
		tdeeKcal: tdee === null ? null : Math.round(tdee),
		summary,
		systems,
		coverage: { known, total: systems.length },
	};
}

export function biomarkerUnit(name: string): string | null {
	return BIOMARKERS[name]?.unit ?? null;
}
