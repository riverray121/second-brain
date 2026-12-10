/**
 * The health metric catalog: every observation metric this module writes or reads, its unit, how
 * a day's samples combine, and how to show it. Values are stored in these units only.
 */

export type DayAgg = "sum" | "avg" | "last" | "min" | "max";

export interface MetricDef {
	label: string;
	unit: string;
	/** How several samples in one day combine into the day's value. */
	agg: DayAgg;
	digits: number;
}

export const METRICS: Record<string, MetricDef> = {
	"sleep.asleep": { label: "Sleep", unit: "h", agg: "sum", digits: 1 },
	"sleep.inbed": { label: "In bed", unit: "h", agg: "sum", digits: 1 },
	"sleep.deep": { label: "Deep sleep", unit: "h", agg: "sum", digits: 1 },
	"sleep.rem": { label: "REM sleep", unit: "h", agg: "sum", digits: 1 },
	"sleep.core": { label: "Core sleep", unit: "h", agg: "sum", digits: 1 },
	"sleep.awake": { label: "Awake in bed", unit: "h", agg: "sum", digits: 1 },
	"sleep.score": { label: "Sleep score", unit: "", agg: "last", digits: 0 },
	"hr.resting": { label: "Resting heart rate", unit: "bpm", agg: "avg", digits: 0 },
	"hr.sleep_low": { label: "Lowest heart rate in sleep", unit: "bpm", agg: "min", digits: 0 },
	"hr.walking": { label: "Walking heart rate", unit: "bpm", agg: "avg", digits: 0 },
	"hr.avg": { label: "Average heart rate", unit: "bpm", agg: "avg", digits: 0 },
	"hr.max": { label: "Max heart rate", unit: "bpm", agg: "max", digits: 0 },
	"hr.min": { label: "Min heart rate", unit: "bpm", agg: "min", digits: 0 },
	"hrv.sdnn": { label: "HRV (SDNN)", unit: "ms", agg: "avg", digits: 0 },
	"hrv.rmssd": { label: "HRV (rMSSD)", unit: "ms", agg: "avg", digits: 0 },
	"readiness.score": { label: "Readiness", unit: "", agg: "last", digits: 0 },
	"temp.deviation": { label: "Body temperature deviation", unit: "°C", agg: "last", digits: 2 },
	"activity.steps": { label: "Steps", unit: "steps", agg: "sum", digits: 0 },
	"activity.active_kcal": { label: "Active energy", unit: "kcal", agg: "sum", digits: 0 },
	"activity.basal_kcal": { label: "Resting energy", unit: "kcal", agg: "sum", digits: 0 },
	"activity.exercise_min": { label: "Exercise", unit: "min", agg: "sum", digits: 0 },
	"activity.stand_hours": { label: "Stand hours", unit: "h", agg: "sum", digits: 0 },
	"activity.distance_km": { label: "Walking and running", unit: "km", agg: "sum", digits: 1 },
	"activity.flights": { label: "Flights climbed", unit: "flights", agg: "sum", digits: 0 },
	"activity.daylight_min": { label: "Time in daylight", unit: "min", agg: "sum", digits: 0 },
	"cardio.vo2max": { label: "VO2 max", unit: "ml/kg/min", agg: "last", digits: 1 },
	"body.weight": { label: "Weight", unit: "kg", agg: "last", digits: 1 },
	"body.fat_pct": { label: "Body fat", unit: "%", agg: "last", digits: 1 },
	"body.lean_kg": { label: "Lean mass", unit: "kg", agg: "last", digits: 1 },
	"body.muscle_kg": { label: "Skeletal muscle", unit: "kg", agg: "last", digits: 1 },
	"body.visceral_fat": { label: "Visceral fat level", unit: "", agg: "last", digits: 0 },
	"body.bmi": { label: "BMI", unit: "", agg: "last", digits: 1 },
	"resp.rate": { label: "Respiratory rate", unit: "/min", agg: "avg", digits: 1 },
	"spo2.avg": { label: "Blood oxygen", unit: "%", agg: "avg", digits: 0 },
	"bp.systolic": { label: "Blood pressure, systolic", unit: "mmHg", agg: "avg", digits: 0 },
	"bp.diastolic": { label: "Blood pressure, diastolic", unit: "mmHg", agg: "avg", digits: 0 },
	"glucose.blood": { label: "Blood glucose", unit: "mg/dL", agg: "avg", digits: 0 },
	"mind.mindful_min": { label: "Mindful minutes", unit: "min", agg: "sum", digits: 0 },
	"nutrition.kcal": { label: "Calories eaten", unit: "kcal", agg: "sum", digits: 0 },
	"nutrition.protein_g": { label: "Protein", unit: "g", agg: "sum", digits: 0 },
	"nutrition.carbs_g": { label: "Carbohydrates", unit: "g", agg: "sum", digits: 0 },
	"nutrition.fat_g": { label: "Fat", unit: "g", agg: "sum", digits: 0 },
	"nutrition.fiber_g": { label: "Fiber", unit: "g", agg: "sum", digits: 0 },
	"nutrition.sugar_g": { label: "Sugar", unit: "g", agg: "sum", digits: 0 },
	"nutrition.sodium_mg": { label: "Sodium", unit: "mg", agg: "sum", digits: 0 },
};

export function metricDef(metric: string): MetricDef {
	if (metric.startsWith("lab.")) {
		return { label: labLabel(metric.slice(4)), unit: "", agg: "last", digits: 2 };
	}
	return METRICS[metric] ?? { label: metric, unit: "", agg: "last", digits: 1 };
}

/** Words in biomarker names that are written as acronyms or with their own casing. */
const LAB_WORDS: Record<string, string> = {
	ldl: "LDL",
	hdl: "HDL",
	vldl: "VLDL",
	alt: "ALT",
	ast: "AST",
	ggt: "GGT",
	alp: "ALP",
	tsh: "TSH",
	t3: "T3",
	t4: "T4",
	ft3: "Free T3",
	ft4: "Free T4",
	hba1c: "HbA1c",
	apob: "ApoB",
	crp: "CRP",
	hscrp: "hs-CRP",
	hs: "hs",
	egfr: "eGFR",
	bun: "BUN",
	wbc: "WBC",
	rbc: "RBC",
	mcv: "MCV",
	mch: "MCH",
	mchc: "MCHC",
	rdw: "RDW",
	psa: "PSA",
	b12: "B12",
	b6: "B6",
	d: "D",
	"25oh": "(25-OH)",
	dhea: "DHEA",
	shbg: "SHBG",
	lh: "LH",
	fsh: "FSH",
	igf: "IGF",
	ua: "UA",
	a: "(a)",
};

export function labLabel(name: string): string {
	return name
		.split("_")
		.map((w, i) => LAB_WORDS[w] ?? (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
		.join(" ")
		.replace(/^./, (c) => c.toUpperCase());
}

/**
 * Sources, best first. When two sources report the same metric for the same day (an Apple Health
 * backfill and Health Auto Export, or Apple Health and Oura), the day takes the best one, so
 * totals are never added across sources.
 */
export const SOURCE_PRIORITY = [
	"owner",
	"health.hae",
	"health.apple",
	"health.oura",
	"health.strava",
	"health.bodycomp",
	"health.clinical",
	"health.labs",
];

export const SOURCES = {
	hae: "health.hae",
	apple: "health.apple",
	oura: "health.oura",
	strava: "health.strava",
	labs: "health.labs",
	clinical: "health.clinical",
	bodycomp: "health.bodycomp",
	vax: "health.vax",
} as const;
