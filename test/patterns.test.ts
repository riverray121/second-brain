import assert from "node:assert/strict";
import { test } from "node:test";
import { findPairs, MIN_DAYS, pearson, type Series } from "../src/core/patterns.ts";
import { addDays } from "../src/core/time.ts";

const days = (n: number) => Array.from({ length: n }, (_, i) => addDays("2026-09-01", i));
const series = (module: string, id: string, values: number[]): Series => ({
	module,
	id,
	label: id,
	unit: "",
	points: days(values.length).map((day, i) => ({ day, value: values[i] as number })),
});

test("pearson is 1, -1, and 0 where it should be", () => {
	assert.equal(pearson([1, 2, 3], [2, 4, 6]).toFixed(3), "1.000");
	assert.equal(pearson([1, 2, 3], [3, 2, 1]).toFixed(3), "-1.000");
	assert.equal(pearson([1, 1, 1], [1, 2, 3]), 0);
});

test("a next-day link across modules is found; same-module pairs and short overlaps are not", () => {
	const n = 40;
	const late = Array.from({ length: n }, (_, i) => 19 + ((i * 7) % 5));
	// Sleep the next night falls as the last meal gets later.
	const sleep = Array.from({ length: n }, (_, i) =>
		i === 0 ? 7 : 9.5 - 0.5 * ((late[i - 1] as number) - 19),
	);
	const steps = Array.from({ length: n }, (_, i) => 8000 + ((i * 3) % 7) * 100);
	const pairs = findPairs([
		series("food", "last_meal_hour", late),
		series("health", "sleep_hours", sleep),
		series("health", "steps", steps),
		series("journal", "mood", late.slice(0, MIN_DAYS - 1)),
	]);
	const top = pairs[0];
	assert.ok(top);
	assert.equal(top.a.id, "last_meal_hour");
	assert.equal(top.b.id, "sleep_hours");
	assert.equal(top.lag, 1);
	assert.ok(top.r < -0.9);
	assert.ok(pairs.every((p) => p.a.module !== p.b.module));
	assert.ok(
		pairs.every((p) => p.a.id !== "mood" && p.b.id !== "mood"),
		"too few days",
	);
});
