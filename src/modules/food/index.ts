import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { BrainModule, Extractor } from "../../core/module.ts";
import { addDays, isoWeek, localDay, nowIso } from "../../core/time.ts";
import { tool } from "../../core/tool.ts";
import {
	ESTIMATE_PROMPT,
	type MealEstimate,
	MealEstimate as MealEstimateSchema,
	type Totals,
} from "./nutrition.ts";
import { foodSeries } from "./series.ts";
import {
	currentTargets,
	dailyTotals,
	localToIso,
	type Meal,
	type MealProps,
	mealsOn,
	saveMeal,
} from "./store.ts";
import { foodRoutes } from "./views.ts";

const SYSTEM = `You estimate the nutrition of one person's meals for their private food log.\n\n${ESTIMATE_PROMPT}`;

const Label = z.object({
	product: z.string(),
	servingSize: z.string().describe("As printed, e.g. '1 bottle (330 ml)'"),
	servingsEaten: z
		.number()
		.positive()
		.describe("From the owner's note ('ate two', 'half'); 1 when the note says nothing"),
	perServing: z.object({
		kcal: z.number().nonnegative(),
		protein_g: z.number().nonnegative(),
		carbs_g: z.number().nonnegative(),
		fat_g: z.number().nonnegative(),
		fiber_g: z.number().nonnegative().nullable(),
		sugar_g: z.number().nonnegative().nullable(),
		satfat_g: z.number().nonnegative().nullable(),
		sodium_mg: z.number().nonnegative().nullable(),
		calcium_mg: z.number().nonnegative().nullable(),
		iron_mg: z.number().nonnegative().nullable(),
		potassium_mg: z.number().nonnegative().nullable(),
	}),
	eatenAt: z.string().nullable().describe("Local HH:MM when the note gives it, else null"),
});

function labelToEstimate(l: z.infer<typeof Label>): MealEstimate {
	const s = l.servingsEaten;
	const p = l.perServing;
	const x = (v: number | null) => (v === null ? 0 : v * s);
	const m = (v: number | null) => (v === null ? null : v * s);
	return {
		mealType: "snack",
		eatenAt: l.eatenAt,
		description: s === 1 ? l.product : `${l.product} x${s}`,
		items: [
			{
				name: l.product,
				portion: `${s} x ${l.servingSize}`,
				grams: null,
				kcal: p.kcal * s,
				protein_g: p.protein_g * s,
				carbs_g: p.carbs_g * s,
				fat_g: p.fat_g * s,
				fiber_g: x(p.fiber_g),
				sugar_g: x(p.sugar_g),
				satfat_g: x(p.satfat_g),
				sodium_mg: x(p.sodium_mg),
				confidence: "high",
			},
		],
		micros: {
			iron_mg: m(p.iron_mg),
			calcium_mg: m(p.calcium_mg),
			potassium_mg: m(p.potassium_mg),
			vitc_mg: null,
			vitd_mcg: null,
			b12_mcg: null,
			omega3_g: null,
		},
		notes: "From the nutrition label",
	};
}

function eatenAt(ctx: Ctx, receivedAt: string, hhmm: string | null): string {
	if (!hhmm || !/^\d{1,2}:\d{2}$/.test(hhmm)) return receivedAt;
	const at = localToIso(localDay(receivedAt, ctx.cfg.owner.timezone), hhmm, ctx.cfg.owner.timezone);
	// A time later than the upload belongs to the day before ("dinner at 21:00" sent after midnight).
	return at > receivedAt ? new Date(new Date(at).getTime() - 86_400_000).toISOString() : at;
}

async function estimate(
	ctx: Ctx,
	description: string,
	photoPath: string | null,
	previous?: MealProps,
): Promise<MealEstimate> {
	return ctx.llm.json({
		name: "estimate-meal",
		system: SYSTEM,
		prompt: [
			`Owner's words: ${description}`,
			previous
				? `Earlier estimate to correct (apply the owner's words as a correction to it):\n${JSON.stringify({ description: previous.description, items: previous.items }, null, 1)}`
				: null,
		]
			.filter(Boolean)
			.join("\n\n"),
		schema: MealEstimateSchema,
		files: photoPath ? [photoPath] : undefined,
	});
}

function summarize(m: Meal): string {
	const t = m.props.totals;
	return `${m.props.description}: ${Math.round(t.kcal ?? 0)} kcal, ${Math.round(t.protein_g ?? 0)} g protein (${m.props.confidence} confidence)`;
}

/** Keeps each extractor's schema type for its `apply`, then widens it for the module list. */
const typed = <S extends z.ZodType>(e: Extractor<S>) => e as unknown as Extractor;

function extractors(ctx: Ctx): Extractor[] {
	return [
		typed({
			kind: "meal_photo",
			domain: "health",
			description:
				"A photo of food or a drink the owner ate or is about to eat (a plate, bowl, takeout, a menu item they ordered). A note like 'lunch' or 'half of this' means it is a meal.",
			prompt: ESTIMATE_PROMPT,
			schema: MealEstimateSchema,
			apply: async (doc, data) => {
				const meal = saveMeal(ctx, {
					key: `doc-${doc.id}`,
					at: eatenAt(ctx, doc.createdAt, data.eatenAt),
					estimate: data,
					docId: doc.id,
					ownerText: doc.note,
				});
				return summarize(meal);
			},
		}),
		typed({
			kind: "nutrition_label",
			domain: "health",
			description:
				"A photo of a packaged food's nutrition facts label (營養標示), meaning the owner ate that product.",
			prompt:
				"Read the per-serving values exactly as printed. Convert kJ to kcal only when kcal is not printed (divide by 4.184). Servings eaten come from the owner's note.",
			schema: Label,
			apply: async (doc, data) => {
				const est = labelToEstimate(data);
				const meal = saveMeal(ctx, {
					key: `doc-${doc.id}`,
					at: eatenAt(ctx, doc.createdAt, est.eatenAt),
					estimate: est,
					docId: doc.id,
					ownerText: doc.note,
				});
				return summarize(meal);
			},
		}),
	];
}

/** Weekly patterns for the ISO week that ended before `today`: one finding per pattern. */
export function weeklyPatterns(ctx: Ctx, today: string): string[] {
	const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
	const end = addDays(today, -dow - 1);
	const start = addDays(end, -6);
	const week = isoWeek(start);
	const days = [...dailyTotals(ctx, start, end).values()];
	if (days.length < 4) return [];
	const t = currentTargets(ctx, today);
	const avg = (k: keyof Totals) => days.reduce((s, d) => s + (d[k] ?? 0), 0) / days.length;
	const raised: string[] = [];
	const raise = (key: string, title: string, body: string) => {
		ctx.insights.raise({
			key: `food.week.${week}.${key}`,
			module: "food",
			level: "digest",
			title,
			body,
			suggestions: [{ label: "Open food log", href: "/food" }],
		});
		raised.push(key);
	};
	if (t.protein_g) {
		const short = days.filter((d) => (d.protein_g ?? 0) < (t.protein_g ?? 0) * 0.9).length;
		if (short >= 5)
			raise(
				"protein",
				"Protein ran low most days",
				`Protein was under your ${t.protein_g} g target on ${short} of ${days.length} logged days (${start} to ${end}), averaging ${Math.round(avg("protein_g"))} g. Eggs, tofu, chicken, fish, or Greek yogurt at breakfast closes most of the gap.`,
			);
	}
	const fiber = avg("fiber_g");
	if (fiber < t.fiber_g[0] * 0.75)
		raise(
			"fiber",
			"Fiber was low this week",
			`You averaged ${Math.round(fiber)} g of fiber a day (${start} to ${end}); the target is ${t.fiber_g[0]} to ${t.fiber_g[1]} g. Vegetables at two meals, fruit, beans, or oats raise it.`,
		);
	const sodium = avg("sodium_mg");
	if (sodium > t.sodium_mg)
		raise(
			"sodium",
			"Sodium was high this week",
			`You averaged ${Math.round(sodium)} mg of sodium a day (${start} to ${end}), over the ${t.sodium_mg} mg limit. Soups, sauces, and instant noodles are the usual sources.`,
		);
	return raised;
}

export const foodModule: BrainModule = {
	dailySeries: foodSeries,
	id: "food",
	title: "Food",
	description:
		"Meals from photos and words: calories, protein, fiber, sodium, and micronutrients against daily targets.",
	icon: "food",
	nav: 5,

	extractors,

	jobs: (ctx) => [
		{
			id: "food.weekly",
			schedule: { at: "09:00", weekday: 1 },
			run: async () => {
				const r = weeklyPatterns(ctx, ctx.today());
				return r.length ? `patterns: ${r.join(", ")}` : undefined;
			},
		},
	],

	tools: (server, ctx) => {
		tool(
			server,
			"log_meal",
			"Logs a meal from the owner's words (and optionally a photo on this machine): estimates calories, macros and micronutrients and stores it. Returns the meal.",
			{
				description: z.string(),
				at: z.string().optional().describe("ISO instant eaten; default now"),
				photo_path: z.string().optional(),
			},
			async ({ description, at, photo_path }) => {
				let docId: string | null = null;
				if (photo_path) {
					const { doc } = ctx.vault.add(photo_path, { origin: "mcp", note: description });
					// Marked read at once so intake does not log the same photo a second time.
					ctx.vault.update(doc.id, { status: "understood", kind: "meal_photo", domain: "health" });
					docId = doc.id;
				}
				const est = await estimate(
					ctx,
					description,
					docId ? (ctx.vault.get(docId)?.path ?? null) : null,
				);
				const when = at ?? eatenAt(ctx, nowIso(), est.eatenAt);
				const meal = saveMeal(ctx, {
					key: docId ? `doc-${docId}` : `t${Date.now()}`,
					at: when,
					estimate: est,
					docId,
					ownerText: description,
				});
				if (docId)
					ctx.vault.update(docId, {
						title: est.description,
						summary: summarize(meal),
						data: est,
						docDate: meal.props.day,
					});
				return { id: meal.id, ...meal.props };
			},
		);
		tool(
			server,
			"meals",
			"Meals logged on one day.",
			{ day: z.string().describe("YYYY-MM-DD") },
			({ day }) => mealsOn(ctx, day).map((m) => ({ id: m.id, ...m.props })),
		);
		tool(
			server,
			"nutrition",
			"Daily nutrient totals for a day or a range, with the owner's targets.",
			{ from: z.string(), to: z.string().optional() },
			({ from, to }) => ({
				targets: currentTargets(ctx, ctx.today()),
				days: Object.fromEntries(dailyTotals(ctx, from, to ?? from)),
			}),
		);
		tool(
			server,
			"correct_meal",
			"Re-estimates a logged meal with the owner's correction ('it was a small bowl', 'no rice', 'add a latte').",
			{ id: z.string().describe("meal:<key>"), correction: z.string() },
			async ({ id, correction }) => {
				const meal = ctx.onto.get<MealProps>(id);
				if (meal?.type !== "meal") throw new Error(`no meal ${id}`);
				const photo = meal.props.docId ? (ctx.vault.get(meal.props.docId)?.path ?? null) : null;
				const est = await estimate(ctx, correction, photo, meal.props);
				const saved = saveMeal(ctx, {
					key: meal.key,
					at: meal.props.at,
					estimate: est,
					docId: meal.props.docId,
					ownerText: [meal.props.ownerText, correction].filter(Boolean).join(" / "),
				});
				return { id: saved.id, ...saved.props };
			},
		);
	},

	routes: foodRoutes,

	home: async (ctx) => {
		const today = ctx.today();
		const t = currentTargets(ctx, today);
		const days = dailyTotals(ctx, addDays(today, -6), today);
		const now = days.get(today);
		const spark = [...Array(7).keys()].map((i) => days.get(addDays(today, i - 6))?.kcal ?? 0);
		if (!now)
			return {
				title: "Food",
				href: "/food",
				headline: "Nothing yet",
				detail: "Send a photo of your next meal",
				tone: "neutral",
				spark,
			};
		const protein = Math.round(now.protein_g ?? 0);
		return {
			title: "Food",
			href: "/food",
			headline: `${Math.round(now.kcal ?? 0).toLocaleString("en-US")} kcal`,
			detail: t.protein_g ? `${protein} of ${t.protein_g} g protein` : `${protein} g protein`,
			tone: t.protein_g && protein >= t.protein_g ? "good" : "neutral",
			spark,
		};
	},

	brief: async (ctx) => {
		const today = ctx.today();
		const t = currentTargets(ctx, today);
		const days = dailyTotals(ctx, addDays(today, -6), today);
		if (days.size === 0) return "No meals logged in the last 7 days.";
		const list = [...days.values()];
		const avg = (k: keyof Totals) =>
			Math.round(list.reduce((s, d) => s + (d[k] ?? 0), 0) / list.length);
		const todayT = days.get(today);
		return [
			`Logged meals on ${days.size} of the last 7 days.`,
			`7-day average on logged days: ${avg("kcal")} kcal, ${avg("protein_g")} g protein, ${avg("fiber_g")} g fiber, ${avg("sodium_mg")} mg sodium.`,
			`Targets: ${t.kcal ?? "unknown"} kcal, ${t.protein_g ?? "unknown"} g protein, ${t.fiber_g.join("-")} g fiber, under ${t.sodium_mg} mg sodium${t.missing.length ? ` (missing: ${t.missing.join(", ")})` : ""}.`,
			todayT
				? `Today (${today}): ${Math.round(todayT.kcal ?? 0)} kcal, ${Math.round(todayT.protein_g ?? 0)} g protein.`
				: `Nothing logged today (${today}).`,
		].join("\n");
	},

	rebuild: async (ctx) => {
		const docs = ctx.vault
			.list({ limit: 10_000 })
			.filter((d) => (d.kind === "meal_photo" || d.kind === "nutrition_label") && d.data);
		const ex = extractors(ctx);
		let n = 0;
		for (const d of docs) {
			const e = ex.find((x) => x.kind === d.kind);
			if (!e) continue;
			const parsed = e.schema.safeParse(d.data);
			if (!parsed.success) continue;
			await e.apply(d, parsed.data);
			n++;
		}
		return `rebuilt ${n} meal(s) from documents; meals logged by words are kept as they are`;
	},
};
