import assert from "node:assert/strict";
import { test } from "node:test";
import { noonOf } from "../src/core/ontology.ts";
import { addDays, isoWeek } from "../src/core/time.ts";
import { foodModule, weeklyPatterns } from "../src/modules/food/index.ts";
import type { MealEstimate } from "../src/modules/food/nutrition.ts";
import { targets } from "../src/modules/food/nutrition.ts";
import { dailyTotals, localToIso, mealsOn, saveMeal } from "../src/modules/food/store.ts";
import { testKernel } from "./helpers.ts";

function est(kcal: number, protein: number, extra: Partial<MealEstimate> = {}): MealEstimate {
	return {
		mealType: "lunch",
		eatenAt: null,
		description: "Test meal",
		items: [
			{
				name: "food",
				portion: "1 plate",
				grams: 300,
				kcal,
				protein_g: protein,
				carbs_g: 50,
				fat_g: 10,
				fiber_g: 4,
				sugar_g: 5,
				satfat_g: 3,
				sodium_mg: 900,
				confidence: "medium",
			},
		],
		micros: {
			iron_mg: 2,
			calcium_mg: null,
			potassium_mg: null,
			vitc_mg: null,
			vitd_mcg: null,
			b12_mcg: null,
			omega3_g: null,
		},
		notes: "",
		...extra,
	};
}

test("targets use Mifflin-St Jeor with measured activity when present", () => {
	const me = { sex: "male" as const, heightCm: 180, birthDate: "1995-01-01" };
	const plain = targets(me, "2026-12-10", 75, null);
	// BMR = 10*75 + 6.25*180 - 5*31 + 5 = 1725
	assert.equal(plain.kcal, Math.round(1725 * 1.4));
	assert.equal(plain.protein_g, 120);
	assert.deepEqual(plain.missing, []);
	assert.equal(targets(me, "2026-12-10", 75, 400).kcal, Math.round(1725 * 1.2 + 400));
	const none = targets({}, "2026-12-10", null, null);
	assert.equal(none.kcal, null);
	assert.deepEqual(none.missing, ["weight", "height", "birth date", "sex"]);
});

test("meals sum per local day and a re-estimate replaces, not adds", () => {
	const { ctx } = testKernel([foodModule]);
	const tz = ctx.cfg.owner.timezone;
	saveMeal(ctx, {
		key: "a",
		at: localToIso("2026-12-01", "08:00", tz),
		estimate: est(400, 20),
		docId: null,
		ownerText: null,
	});
	saveMeal(ctx, {
		key: "b",
		at: localToIso("2026-12-01", "23:30", tz),
		estimate: est(600, 30),
		docId: null,
		ownerText: null,
	});
	saveMeal(ctx, {
		key: "b",
		at: localToIso("2026-12-01", "23:30", tz),
		estimate: est(500, 35),
		docId: null,
		ownerText: null,
	});
	const day = dailyTotals(ctx, "2026-12-01", "2026-12-01").get("2026-12-01");
	assert.equal(day?.kcal, 900);
	assert.equal(day?.protein_g, 55);
	assert.equal(day?.iron_mg, 4);
	assert.deepEqual(ctx.onto.daily("nutrition.kcal", "sum", "2026-12-01", "2026-12-02"), [
		{ day: "2026-12-01", value: 900 },
	]);
	assert.equal(mealsOn(ctx, "2026-12-01").length, 2);
});

test("local times convert to instants in the owner's zone", () => {
	assert.equal(
		localToIso("2026-12-01", "12:00", "Asia/Singapore"),
		noonOf("2026-12-01", "Asia/Singapore"),
	);
	assert.equal(localToIso("2026-12-01", "08:30", "Asia/Singapore"), "2026-12-01T00:30:00.000Z");
});

test("iso weeks", () => {
	assert.equal(isoWeek("2026-12-10"), "2026-W50");
	assert.equal(isoWeek("2026-01-01"), "2026-W01");
	assert.equal(isoWeek("2027-01-01"), "2026-W53");
});

test("a week of low protein raises one finding keyed by the week", () => {
	const { ctx } = testKernel([foodModule]);
	ctx.onto.observe({
		metric: "body.weight",
		at: "2026-11-01T00:00:00Z",
		value: 75,
		unit: "kg",
		source: "t",
	});
	const monday = "2026-12-14";
	for (let i = 1; i <= 7; i++) {
		const day = addDays(monday, -i);
		saveMeal(ctx, {
			key: `m${i}`,
			at: noonOf(day, ctx.cfg.owner.timezone),
			estimate: est(1800, 60),
			docId: null,
			ownerText: null,
		});
	}
	const raised = weeklyPatterns(ctx, monday);
	assert.ok(raised.includes("protein"));
	assert.ok(raised.includes("fiber"));
	assert.ok(!raised.includes("sodium"));
	weeklyPatterns(ctx, monday);
	assert.equal(
		ctx.insights.list().filter((i) => i.key.startsWith("food.week.2026-W50.")).length,
		2,
	);
});
