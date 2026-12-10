import { z } from "zod";
import type { Me } from "../../core/me.ts";
import { ageOn } from "../../core/time.ts";

/**
 * Nutrient names, the estimate schema the model fills, and daily targets. Each nutrient is stored as
 * one observation per meal under `nutrition.<key>`, so a day's total is a sum.
 */

export const NUTRIENTS = [
	{ key: "kcal", label: "Calories", unit: "kcal" },
	{ key: "protein_g", label: "Protein", unit: "g" },
	{ key: "carbs_g", label: "Carbs", unit: "g" },
	{ key: "fat_g", label: "Fat", unit: "g" },
	{ key: "fiber_g", label: "Fiber", unit: "g" },
	{ key: "sugar_g", label: "Sugar", unit: "g" },
	{ key: "satfat_g", label: "Saturated fat", unit: "g" },
	{ key: "sodium_mg", label: "Sodium", unit: "mg" },
	{ key: "iron_mg", label: "Iron", unit: "mg" },
	{ key: "calcium_mg", label: "Calcium", unit: "mg" },
	{ key: "potassium_mg", label: "Potassium", unit: "mg" },
	{ key: "vitc_mg", label: "Vitamin C", unit: "mg" },
	{ key: "vitd_mcg", label: "Vitamin D", unit: "mcg" },
	{ key: "b12_mcg", label: "Vitamin B12", unit: "mcg" },
	{ key: "omega3_g", label: "Omega-3", unit: "g" },
] as const;

export type NutrientKey = (typeof NUTRIENTS)[number]["key"];
export type Totals = Partial<Record<NutrientKey, number>>;

export const metricOf = (key: NutrientKey) => `nutrition.${key}`;

const n = () => z.number().nonnegative();
const maybe = () => z.number().nonnegative().nullable();

export const Item = z.object({
	name: z.string(),
	portion: z.string().describe("Portion in plain words, e.g. '1 bowl', '2 slices'"),
	grams: maybe().describe("Estimated edible weight in grams"),
	kcal: n(),
	protein_g: n(),
	carbs_g: n(),
	fat_g: n(),
	fiber_g: n(),
	sugar_g: n(),
	satfat_g: n(),
	sodium_mg: n(),
	confidence: z.enum(["low", "medium", "high"]),
});
export type Item = z.infer<typeof Item>;

export const Micros = z.object({
	iron_mg: maybe(),
	calcium_mg: maybe(),
	potassium_mg: maybe(),
	vitc_mg: maybe(),
	vitd_mcg: maybe(),
	b12_mcg: maybe(),
	omega3_g: maybe(),
});

export const MealEstimate = z.object({
	mealType: z.enum(["breakfast", "lunch", "dinner", "snack", "drink"]),
	eatenAt: z
		.string()
		.nullable()
		.describe("Local time eaten as HH:MM when the note says it, else null"),
	description: z.string().describe("Short plain description, e.g. 'Beef noodle soup with greens'"),
	items: z.array(Item).min(1),
	micros: Micros.describe("Whole-meal totals, null where not reasonably estimable"),
	notes: z.string().describe("One line on what the estimate assumed, or an empty string"),
});
export type MealEstimate = z.infer<typeof MealEstimate>;

export const ESTIMATE_PROMPT = `Estimate what the owner ate and its nutrition.
- Identify every distinct food and drink. Estimate realistic portions in grams from visual cues (plate and bowl size, utensils, packaging).
- Taiwanese and other Asian dishes are common (beef noodle soup, lu rou fan, bento boxes, dumplings, bubble tea, convenience store meals): use typical local recipes and portion sizes, including oil, sauces and sugar in drinks.
- The owner's note overrides the picture: "half of this", "shared", "no rice", "large" change the portion. A note may also give the time eaten.
- Give per-item calories and macros, and whole-meal micronutrients only where a reasonable estimate exists.
- Confidence per item: high for packaged or clearly sized food, medium for typical dishes, low when hidden ingredients dominate.
This is an estimate: be careful and realistic, never round everything to the same number.`;

const MACROS = [
	"kcal",
	"protein_g",
	"carbs_g",
	"fat_g",
	"fiber_g",
	"sugar_g",
	"satfat_g",
	"sodium_mg",
] as const;

export function totalsOf(est: Pick<MealEstimate, "items" | "micros">): Totals {
	const t: Totals = {};
	for (const k of MACROS) t[k] = round(est.items.reduce((s, i) => s + i[k], 0));
	for (const [k, v] of Object.entries(est.micros)) if (v !== null) t[k as NutrientKey] = round(v);
	return t;
}

export function mealConfidence(items: Item[]): "low" | "medium" | "high" {
	const score = { low: 0, medium: 1, high: 2 };
	const kcal = items.reduce((s, i) => s + i.kcal, 0) || 1;
	const avg = items.reduce((s, i) => s + score[i.confidence] * (i.kcal / kcal), 0);
	return avg >= 1.5 ? "high" : avg >= 0.75 ? "medium" : "low";
}

function round(v: number): number {
	return Math.round(v * 10) / 10;
}

export interface Targets {
	kcal: number | null;
	protein_g: number | null;
	fiber_g: [number, number];
	sodium_mg: number;
	/** What is missing for the full set, e.g. "birth date, height". */
	missing: string[];
	basis: string;
}

/**
 * Daily targets: protein 1.6 g per kg; calories from Mifflin-St Jeor BMR times 1.2 plus the average
 * measured active energy, or times 1.4 when no activity data exists; fiber 30 to 38 g; sodium under
 * 2300 mg.
 */
export function targets(
	me: Me,
	today: string,
	weightKg: number | null,
	avgActiveKcal: number | null,
): Targets {
	const missing: string[] = [];
	if (!weightKg) missing.push("weight");
	if (!me.heightCm) missing.push("height");
	if (!me.birthDate) missing.push("birth date");
	if (!me.sex) missing.push("sex");
	let kcal: number | null = null;
	let basis = "";
	if (weightKg && me.heightCm && me.birthDate && me.sex) {
		const age = ageOn(me.birthDate, today);
		const bmr = 10 * weightKg + 6.25 * me.heightCm - 5 * age + (me.sex === "male" ? 5 : -161);
		kcal = avgActiveKcal !== null ? Math.round(bmr * 1.2 + avgActiveKcal) : Math.round(bmr * 1.4);
		basis =
			avgActiveKcal !== null
				? `BMR ${Math.round(bmr)} x 1.2 + ${Math.round(avgActiveKcal)} active kcal`
				: `BMR ${Math.round(bmr)} x 1.4 (no activity data)`;
	}
	return {
		kcal,
		protein_g: weightKg ? Math.round(weightKg * 1.6) : null,
		fiber_g: me.sex === "female" ? [25, 30] : [30, 38],
		sodium_mg: 2300,
		missing,
		basis,
	};
}
