import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays } from "../src/core/time.ts";
import { AppleAggregator } from "../src/modules/health/connectors/apple-xml.ts";
import { importHae, parseHae } from "../src/modules/health/connectors/hae.ts";
import { ouraDays } from "../src/modules/health/connectors/oura.ts";
import { applyLabReport } from "../src/modules/health/extractors.ts";
import { bodyModel } from "../src/modules/health/gather.ts";
import { healthModule } from "../src/modules/health/index.ts";
import { applyRules, ruleFindings } from "../src/modules/health/insights.ts";
import { labStatus } from "../src/modules/health/labs.ts";
import { computeModel, type ModelInput } from "../src/modules/health/model.ts";
import { dailyBest, workoutsSince, writeDay } from "../src/modules/health/store.ts";
import { testKernel } from "./helpers.ts";

const HAE = {
	data: {
		metrics: [
			{
				name: "step_count",
				units: "count",
				data: [
					{ date: "2026-12-08 00:00:00 +0800", qty: 8000 },
					{ date: "2026-12-09 00:00:00 +0800", qty: 6500 },
				],
			},
			{
				name: "weight_body_mass",
				units: "lb",
				data: [{ date: "2026-12-09 07:00:00 +0800", qty: 160 }],
			},
			{
				name: "heart_rate",
				units: "count/min",
				data: [{ date: "2026-12-09 00:00:00 +0800", Min: 48, Avg: 66, Max: 150 }],
			},
			{
				name: "body_fat_percentage",
				units: "%",
				data: [{ date: "2026-12-09 07:00:00 +0800", qty: 0.18 }],
			},
			{
				name: "sleep_analysis",
				units: "hr",
				data: [
					{
						date: "2026-12-09 00:00:00 +0800",
						asleep: 0,
						totalSleep: 7.25,
						inBed: 7.9,
						deep: 1.1,
						rem: 1.6,
						core: 4.55,
						sleepEnd: "2026-12-09 07:10:00 +0800",
					},
				],
			},
			{
				name: "sleep_analysis",
				units: "hr",
				data: [
					{
						startDate: "2026-12-07 23:30:00 +0800",
						endDate: "2026-12-08 01:30:00 +0800",
						value: "Core",
						qty: 2,
					},
					{
						startDate: "2026-12-08 01:30:00 +0800",
						endDate: "2026-12-08 02:30:00 +0800",
						value: "Deep",
						qty: 1,
					},
					{
						startDate: "2026-12-08 02:30:00 +0800",
						endDate: "2026-12-08 02:45:00 +0800",
						value: "Awake",
						qty: 0.25,
					},
				],
			},
		],
		workouts: [
			{
				id: "W1",
				name: "Outdoor Run",
				start: "2026-12-09 18:00:00 +0800",
				end: "2026-12-09 18:40:00 +0800",
				duration: 2400,
				activeEnergyBurned: { qty: 400, units: "kcal" },
				distance: { qty: 3.1, units: "mi" },
				avgHeartRate: { qty: 152, units: "count/min" },
			},
		],
	},
};

const val = (days: { metric: string; day: string; value: number }[], metric: string, day: string) =>
	days.find((d) => d.metric === metric && d.day === day)?.value;

test("Health Auto Export: metrics, unit conversion, both sleep formats, workouts", () => {
	const p = parseHae(HAE);
	assert.equal(val(p.days, "activity.steps", "2026-12-08"), 8000);
	assert.ok(Math.abs((val(p.days, "body.weight", "2026-12-09") ?? 0) - 72.57) < 0.01);
	assert.equal(val(p.days, "body.fat_pct", "2026-12-09"), 18);
	assert.equal(val(p.days, "hr.avg", "2026-12-09"), 66);
	assert.equal(val(p.days, "sleep.asleep", "2026-12-09"), 7.25);
	assert.equal(val(p.days, "sleep.asleep", "2026-12-08"), 3);
	assert.equal(val(p.days, "sleep.deep", "2026-12-08"), 1);
	assert.equal(val(p.days, "sleep.awake", "2026-12-08"), 0.25);
	assert.equal(p.workouts.length, 1);
	const w = p.workouts[0]?.props;
	assert.equal(w?.durationMin, 40);
	assert.ok(Math.abs((w?.distanceKm ?? 0) - 4.989) < 0.01);
	assert.equal(w?.day, "2026-12-09");
	assert.throws(() => parseHae({ hello: 1 }), /not a Health Auto Export payload/);
});

test("Apple Health export lines: per-source totals, sleep to the wake day, workouts", () => {
	const a = new AppleAggregator();
	const rec = (
		type: string,
		src: string,
		start: string,
		end: string,
		value: string,
		unit = "count",
	) =>
		`  <Record type="${type}" sourceName="${src}" unit="${unit}" creationDate="${end}" startDate="${start}" endDate="${end}" value="${value}"/>`;
	for (const l of [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<HealthData locale="en_US">',
		rec(
			"HKQuantityTypeIdentifierStepCount",
			"iPhone",
			"2026-12-08 09:00:00 +0800",
			"2026-12-08 09:10:00 +0800",
			"1000",
		),
		rec(
			"HKQuantityTypeIdentifierStepCount",
			"iPhone",
			"2026-12-08 12:00:00 +0800",
			"2026-12-08 12:10:00 +0800",
			"500",
		),
		rec(
			"HKQuantityTypeIdentifierStepCount",
			"Watch",
			"2026-12-08 09:00:00 +0800",
			"2026-12-08 09:10:00 +0800",
			"1200",
		),
		rec(
			"HKQuantityTypeIdentifierBodyMass",
			"Scale",
			"2026-12-08 07:00:00 +0800",
			"2026-12-08 07:00:00 +0800",
			"70.5",
			"kg",
		),
		`  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Watch" startDate="2026-12-07 23:00:00 +0800" endDate="2026-12-08 03:00:00 +0800" value="HKCategoryValueSleepAnalysisAsleepCore"/>`,
		`  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Watch" startDate="2026-12-08 03:00:00 +0800" endDate="2026-12-08 04:30:00 +0800" value="HKCategoryValueSleepAnalysisAsleepDeep"/>`,
		`  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Phone" startDate="2026-12-07 23:00:00 +0800" endDate="2026-12-08 07:00:00 +0800" value="HKCategoryValueSleepAnalysisInBed"/>`,
		` <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="30" durationUnit="min" sourceName="Watch" startDate="2026-12-08 18:00:00 +0800" endDate="2026-12-08 18:30:00 +0800">`,
		`  <WorkoutStatistics type="HKQuantityTypeIdentifierActiveEnergyBurned" startDate="x" endDate="y" sum="310" unit="kcal"/>`,
		`  <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" startDate="x" endDate="y" sum="5.2" unit="km"/>`,
		" </Workout>",
		"</HealthData>",
	])
		a.line(l);
	const days = a.days();
	assert.equal(val(days, "activity.steps", "2026-12-08"), 1500);
	assert.equal(val(days, "body.weight", "2026-12-08"), 70.5);
	assert.equal(val(days, "sleep.asleep", "2026-12-08"), 5.5);
	assert.equal(val(days, "sleep.deep", "2026-12-08"), 1.5);
	assert.equal(a.workouts.length, 1);
	assert.equal(a.workouts[0]?.props.activeKcal, 310);
	assert.equal(a.workouts[0]?.props.distanceKm, 5.2);
	assert.equal(a.workouts[0]?.props.type, "Running");
});

test("Oura: only the main sleep describes the night", () => {
	assert.deepEqual(
		ouraDays("sleep", { day: "2026-12-09", type: "rest", total_sleep_duration: 1800 }),
		[],
	);
	const d = ouraDays("sleep", {
		day: "2026-12-09",
		type: "long_sleep",
		total_sleep_duration: 25200,
		average_hrv: 55,
	});
	assert.equal(d.find((x) => x.metric === "sleep.asleep")?.value, 7);
	assert.equal(d.find((x) => x.metric === "hrv.rmssd")?.value, 55);
});

test("a day takes its best source, and webhook payloads are kept raw and rebuild the same rows", async () => {
	const k = testKernel([healthModule]);
	const { ctx } = k;
	writeDay(ctx, {
		metric: "activity.steps",
		day: "2026-12-08",
		value: 9999,
		source: "health.apple",
	});
	const r = importHae(ctx, HAE);
	assert.equal(r.workouts, 1);
	assert.equal(dailyBest(ctx, "activity.steps", "2026-12-08", "2026-12-08")[0]?.value, 8000);
	const before = dailyBest(ctx, "sleep.asleep", "2026-12-01", "2026-12-31");
	assert.equal(ctx.raw.sources().find((s) => s.source === "health.hae")?.n, 1);
	await healthModule.rebuild?.(ctx);
	assert.deepEqual(dailyBest(ctx, "sleep.asleep", "2026-12-01", "2026-12-31"), before);
	assert.equal(workoutsSince(ctx, "2026-12-01").length, 1);
});

function input(today: string, over: Partial<ModelInput> = {}): ModelInput {
	const days = (n: number, value: number) =>
		Array.from({ length: n }, (_, i) => ({ day: addDays(today, i - n + 1), value }));
	return {
		today,
		me: { birthDate: "1996-06-01", sex: "male", heightCm: 180 },
		series: {
			"sleep.asleep": days(30, 6.5),
			"activity.steps": days(30, 3000),
			"hr.resting": days(60, 58),
			"body.weight": days(10, 75),
		},
		loggedFoodDays: new Set(),
		labs: [],
		workouts: [],
		...over,
	};
}

test("body model statuses follow the stated thresholds", () => {
	const today = "2026-12-10";
	const m = computeModel(
		input(today, {
			labs: [
				{
					name: "ldl_cholesterol",
					day: "2026-11-01",
					value: 142,
					unit: "mg/dL",
					meta: { refLow: null, refHigh: 130 },
				},
				{ name: "potassium", day: "2026-11-01", value: 6.8, unit: "mmol/L", meta: null },
				{ name: "hba1c", day: "2026-11-01", value: 5.2, unit: "%", meta: null },
			],
		}),
	);
	const sys = (id: string) => m.systems.find((s) => s.id === id);
	assert.equal(m.age, 30);
	assert.equal(sys("sleep")?.status, "watch");
	assert.equal(sys("activity")?.status, "alert");
	assert.equal(sys("heart")?.status, "good");
	assert.equal(sys("body")?.status, "good");
	assert.equal(sys("labs")?.status, "alert");
	assert.equal(sys("nutrition")?.status, "unknown");
	assert.ok(sys("nutrition")?.gap);
	// Mifflin-St Jeor for 75 kg, 180 cm, 30, male.
	assert.equal(m.bmrKcal, 1730);
	assert.equal(labStatus("ldl_cholesterol", 142, "mg/dL", { refHigh: 130 }), "high");
	assert.equal(labStatus("potassium", 6.8, "mmol/L", null), "critical");
	assert.equal(labStatus("hba1c", 5.2, "%", null), "normal");
});

test("findings are keyed by month, critical labs are urgent, and cleared findings resolve", () => {
	const today = "2026-12-10";
	const model = computeModel(
		input(today, {
			labs: [{ name: "potassium", day: "2026-12-01", value: 6.8, unit: "mmol/L", meta: null }],
		}),
	);
	const found = ruleFindings(model);
	const keys = found.map((f) => f.key);
	assert.ok(keys.includes("health.rule.sleep-short.2026-12"));
	assert.ok(keys.includes("health.rule.low-activity.2026-12"));
	assert.equal(
		found.find((f) => f.key === "health.rule.lab-critical.potassium.2026-12-01")?.level,
		"urgent",
	);

	const k = testKernel([healthModule]);
	applyRules(k.ctx, model);
	assert.ok(k.ctx.insights.list().some((i) => i.key === "health.rule.sleep-short.2026-12"));
	const healthy = computeModel(
		input(today, {
			series: {
				"sleep.asleep": input(today).series["sleep.asleep"]?.map((d) => ({ ...d, value: 8 })) ?? [],
			},
		}),
	);
	applyRules(k.ctx, healthy);
	assert.ok(!k.ctx.insights.list().some((i) => i.key === "health.rule.sleep-short.2026-12"));
});

test("a lab report becomes observations the model reads", () => {
	const k = testKernel([healthModule]);
	const doc = {
		id: "Dtest",
		createdAt: "2026-12-01T00:00:00Z",
		docDate: "2026-12-01",
	} as Parameters<typeof applyLabReport>[1];
	applyLabReport(k.ctx, doc, {
		collectedDate: "2026-12-01",
		lab: "Test Lab",
		results: [
			{
				name: "LDL cholesterol",
				rawName: "LDL-C",
				value: 160,
				valueText: null,
				unit: "mg/dL",
				refLow: null,
				refHigh: 130,
				flag: "H",
			},
			{
				name: "vitamin_d_25oh",
				rawName: "25-OH Vit D",
				value: null,
				valueText: "pending",
				unit: "ng/mL",
				refLow: 30,
				refHigh: 100,
				flag: null,
			},
		],
	});
	const labs = bodyModel(k.ctx).systems.find((s) => s.id === "labs")?.labs ?? [];
	assert.equal(labs.length, 1);
	assert.equal(labs[0]?.name, "ldl_cholesterol");
	assert.equal(labs[0]?.status, "high");
});
