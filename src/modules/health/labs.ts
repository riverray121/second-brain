/**
 * Biomarker catalog: canonical names (the `lab.<name>` metrics), panels, the conventional unit,
 * typical adult reference ranges, and critical limits. A report's own range always wins; these
 * ranges apply only when a report gives none and its unit matches. Critical limits follow common
 * hospital critical-value lists and mark values that need a clinician promptly.
 */

export type Panel =
	| "lipids"
	| "glucose"
	| "liver"
	| "kidney"
	| "electrolytes"
	| "thyroid"
	| "blood_count"
	| "vitamins"
	| "hormones"
	| "inflammation"
	| "other";

export const PANEL_TITLES: Record<Panel, string> = {
	lipids: "Lipids",
	glucose: "Glucose and metabolic",
	liver: "Liver",
	kidney: "Kidney",
	electrolytes: "Electrolytes",
	thyroid: "Thyroid",
	blood_count: "Blood count",
	vitamins: "Vitamins and minerals",
	hormones: "Hormones",
	inflammation: "Inflammation",
	other: "Other",
};

export interface Biomarker {
	panel: Panel;
	unit: string;
	low?: number;
	high?: number;
	criticalLow?: number;
	criticalHigh?: number;
}

export const BIOMARKERS: Record<string, Biomarker> = {
	total_cholesterol: { panel: "lipids", unit: "mg/dL", high: 200 },
	ldl_cholesterol: { panel: "lipids", unit: "mg/dL", high: 100 },
	hdl_cholesterol: { panel: "lipids", unit: "mg/dL", low: 40 },
	triglycerides: { panel: "lipids", unit: "mg/dL", high: 150, criticalHigh: 1000 },
	non_hdl_cholesterol: { panel: "lipids", unit: "mg/dL", high: 130 },
	apob: { panel: "lipids", unit: "mg/dL", high: 90 },
	lipoprotein_a: { panel: "lipids", unit: "nmol/L", high: 75 },
	glucose_fasting: {
		panel: "glucose",
		unit: "mg/dL",
		low: 70,
		high: 99,
		criticalLow: 50,
		criticalHigh: 400,
	},
	hba1c: { panel: "glucose", unit: "%", high: 5.6 },
	insulin_fasting: { panel: "glucose", unit: "uIU/mL", low: 2, high: 20 },
	alt: { panel: "liver", unit: "U/L", high: 40 },
	ast: { panel: "liver", unit: "U/L", high: 40 },
	alp: { panel: "liver", unit: "U/L", low: 40, high: 130 },
	ggt: { panel: "liver", unit: "U/L", high: 60 },
	bilirubin_total: { panel: "liver", unit: "mg/dL", high: 1.2, criticalHigh: 15 },
	albumin: { panel: "liver", unit: "g/dL", low: 3.5, high: 5.0 },
	total_protein: { panel: "liver", unit: "g/dL", low: 6.0, high: 8.3 },
	creatinine: { panel: "kidney", unit: "mg/dL", low: 0.6, high: 1.3 },
	bun: { panel: "kidney", unit: "mg/dL", low: 7, high: 20 },
	egfr: { panel: "kidney", unit: "mL/min/1.73m2", low: 90 },
	uric_acid: { panel: "kidney", unit: "mg/dL", low: 3.4, high: 7.0 },
	urine_albumin_creatinine_ratio: { panel: "kidney", unit: "mg/g", high: 30 },
	sodium: {
		panel: "electrolytes",
		unit: "mmol/L",
		low: 135,
		high: 145,
		criticalLow: 120,
		criticalHigh: 160,
	},
	potassium: {
		panel: "electrolytes",
		unit: "mmol/L",
		low: 3.5,
		high: 5.1,
		criticalLow: 2.8,
		criticalHigh: 6.2,
	},
	chloride: { panel: "electrolytes", unit: "mmol/L", low: 98, high: 107 },
	calcium: {
		panel: "electrolytes",
		unit: "mg/dL",
		low: 8.6,
		high: 10.3,
		criticalLow: 6.5,
		criticalHigh: 13,
	},
	co2: { panel: "electrolytes", unit: "mmol/L", low: 23, high: 29 },
	magnesium: { panel: "electrolytes", unit: "mg/dL", low: 1.7, high: 2.2 },
	tsh: { panel: "thyroid", unit: "uIU/mL", low: 0.4, high: 4.0 },
	free_t4: { panel: "thyroid", unit: "ng/dL", low: 0.8, high: 1.8 },
	free_t3: { panel: "thyroid", unit: "pg/mL", low: 2.3, high: 4.2 },
	wbc: {
		panel: "blood_count",
		unit: "10^3/uL",
		low: 4.0,
		high: 11.0,
		criticalLow: 2.0,
		criticalHigh: 30,
	},
	rbc: { panel: "blood_count", unit: "10^6/uL", low: 4.2, high: 5.9 },
	hemoglobin: {
		panel: "blood_count",
		unit: "g/dL",
		low: 12.0,
		high: 17.5,
		criticalLow: 7,
		criticalHigh: 20,
	},
	hematocrit: { panel: "blood_count", unit: "%", low: 36, high: 53 },
	platelets: {
		panel: "blood_count",
		unit: "10^3/uL",
		low: 150,
		high: 400,
		criticalLow: 50,
		criticalHigh: 1000,
	},
	mcv: { panel: "blood_count", unit: "fL", low: 80, high: 100 },
	rdw: { panel: "blood_count", unit: "%", low: 11.5, high: 14.5 },
	neutrophils_pct: { panel: "blood_count", unit: "%", low: 40, high: 75 },
	lymphocytes_pct: { panel: "blood_count", unit: "%", low: 20, high: 45 },
	vitamin_d_25oh: { panel: "vitamins", unit: "ng/mL", low: 30, high: 100 },
	vitamin_b12: { panel: "vitamins", unit: "pg/mL", low: 200, high: 900 },
	folate: { panel: "vitamins", unit: "ng/mL", low: 3 },
	ferritin: { panel: "vitamins", unit: "ng/mL", low: 30, high: 400 },
	iron: { panel: "vitamins", unit: "ug/dL", low: 60, high: 170 },
	transferrin_saturation: { panel: "vitamins", unit: "%", low: 20, high: 50 },
	zinc: { panel: "vitamins", unit: "ug/dL", low: 60, high: 120 },
	testosterone_total: { panel: "hormones", unit: "ng/dL", low: 264, high: 916 },
	testosterone_free: { panel: "hormones", unit: "pg/mL" },
	estradiol: { panel: "hormones", unit: "pg/mL" },
	shbg: { panel: "hormones", unit: "nmol/L", low: 10, high: 57 },
	cortisol_am: { panel: "hormones", unit: "ug/dL", low: 6, high: 23 },
	dhea_s: { panel: "hormones", unit: "ug/dL" },
	psa: { panel: "hormones", unit: "ng/mL", high: 4 },
	hs_crp: { panel: "inflammation", unit: "mg/L", high: 3 },
	esr: { panel: "inflammation", unit: "mm/h", high: 20 },
	homocysteine: { panel: "inflammation", unit: "umol/L", high: 15 },
};

export const BIOMARKER_NAMES = Object.keys(BIOMARKERS);

export function panelOf(name: string): Panel {
	return BIOMARKERS[name]?.panel ?? "other";
}

function sameUnit(a: string | null | undefined, b: string): boolean {
	const norm = (s: string) => s.toLowerCase().replace(/[\sµμ]/g, (c) => (c === " " ? "" : "u"));
	return Boolean(a) && norm(a as string) === norm(b);
}

export interface LabMeta {
	rawName?: string | null;
	refLow?: number | null;
	refHigh?: number | null;
	flag?: string | null;
	valueText?: string | null;
	docId?: string;
	panelId?: string;
}

export type LabStatus = "normal" | "low" | "high" | "critical" | "unknown";

/** The status of one result: the report's flag and range first, then the catalog for matching units. */
export function labStatus(
	name: string,
	value: number,
	unit: string | null,
	meta: LabMeta | null,
): LabStatus {
	const b = BIOMARKERS[name];
	if (b && sameUnit(unit, b.unit)) {
		if (
			(b.criticalLow !== undefined && value < b.criticalLow) ||
			(b.criticalHigh !== undefined && value > b.criticalHigh)
		)
			return "critical";
	}
	const low = meta?.refLow ?? (b && sameUnit(unit, b.unit) ? b.low : undefined) ?? null;
	const high = meta?.refHigh ?? (b && sameUnit(unit, b.unit) ? b.high : undefined) ?? null;
	if (low !== null && value < low) return "low";
	if (high !== null && value > high) return "high";
	const flag = meta?.flag?.toUpperCase() ?? "";
	if (flag.startsWith("H")) return "high";
	if (flag.startsWith("L")) return "low";
	return low === null && high === null ? "unknown" : "normal";
}
