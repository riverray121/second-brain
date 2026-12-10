import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays } from "../src/core/time.ts";
import {
	noticeDate,
	setStatus,
	stage,
	stageFor,
	upsertDeadline,
} from "../src/modules/admin/deadlines.ts";
import { adminModule } from "../src/modules/admin/index.ts";
import { testKernel } from "./helpers.ts";

test("notice dates step back by calendar month and clamp to month end", () => {
	assert.equal(noticeDate("2027-03-31", 1, "months"), "2027-02-28");
	assert.equal(noticeDate("2027-06-15", 2, "months"), "2027-04-15");
	assert.equal(noticeDate("2027-01-10", 2, "months"), "2026-11-10");
	assert.equal(noticeDate("2027-03-31", 2, "weeks"), "2027-03-17");
	assert.equal(noticeDate("2027-03-31", 30, "days"), "2027-03-01");
});

test("stages by days left", () => {
	assert.equal(stageFor(120), null);
	assert.equal(stageFor(90)?.level, "info");
	assert.equal(stageFor(30)?.level, "digest");
	assert.equal(stageFor(7)?.level, "urgent");
	assert.equal(stageFor(-3)?.id, "7d");
});

test("a deadline raises one finding per stage and resolves them when done", () => {
	const { ctx } = testKernel([adminModule]);
	const today = ctx.today();
	const d = upsertDeadline(ctx, { title: "Renew ARC", due: addDays(today, 100), kind: "renewal" });
	assert.equal(ctx.insights.list().length, 0);

	stage(ctx, d, addDays(today, 20));
	let open = ctx.insights.list();
	assert.deepEqual(
		open.map((i) => i.level),
		["info"],
	);

	stage(ctx, d, addDays(today, 75));
	open = ctx.insights.list();
	assert.deepEqual(
		open.map((i) => i.level),
		["digest"],
	);

	stage(ctx, d, addDays(today, 95));
	stage(ctx, d, addDays(today, 96));
	open = ctx.insights.list();
	assert.deepEqual(
		open.map((i) => i.level),
		["urgent"],
	);
	assert.equal(ctx.insights.undeliveredUrgent().length, 1);

	setStatus(ctx, d, "done");
	assert.equal(ctx.insights.list().length, 0);
});

test("snoozed deadlines stay quiet until their date", () => {
	const { ctx } = testKernel([adminModule]);
	const today = ctx.today();
	const d = upsertDeadline(ctx, {
		title: "Pay phone bill",
		due: addDays(today, 3),
		kind: "payment",
	});
	assert.equal(ctx.insights.list().length, 1);
	const s = setStatus(ctx, d, "snoozed", addDays(today, 2));
	assert.equal(ctx.insights.list().length, 0);
	assert.equal(stage(ctx, s, addDays(today, 1)), null);
	assert.equal(stage(ctx, s, addDays(today, 2))?.id, "7d");
	assert.equal(ctx.onto.get(d.id)?.props.status, "open");
});

test("a date long past when its document arrives is history, not an overdue deadline", async () => {
	const { upsertDeadline } = await import("../src/modules/admin/deadlines.ts");
	const k = testKernel([adminModule]);
	const old = upsertDeadline(k.ctx, {
		title: "Renew visa",
		due: "2020-01-01",
		kind: "expiry",
		docId: "Dold",
	});
	assert.equal(old.props.status, "done");
	const manual = upsertDeadline(k.ctx, { title: "Pay fine", due: "2020-01-01", kind: "payment" });
	assert.equal(manual.props.status, "open", "an owner-entered date stays open");
	assert.equal(k.ctx.insights.list().filter((i) => i.key.includes(old.key)).length, 0);
});
