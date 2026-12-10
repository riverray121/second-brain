import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays } from "../src/core/time.ts";
import { journalModule, reviewLoops, weeklyLoopReview } from "../src/modules/journal/index.ts";
import {
	applyEnrichment,
	type LoopProps,
	notionCreatePayload,
	notionHash,
	openLoops,
	saveLoop,
	transition,
	writeEntry,
} from "../src/modules/journal/store.ts";
import { testKernel } from "./helpers.ts";

const reading = {
	mood: 2,
	energy: 3,
	themes: ["money"],
	people: [],
	places: [],
	summary: "Worried about rent and the dentist.",
	closes: [] as string[],
	loops: [
		{
			kind: "todo" as const,
			text: "Book dentist",
			decision: "action" as const,
			action: "Call the clinic",
			nextCheck: "2026-12-12",
			reason: null,
		},
		{
			kind: "worry" as const,
			text: "Rent going up",
			decision: "nothing" as const,
			action: null,
			nextCheck: null,
			reason: "The lease fixes rent until June.",
		},
	],
};

test("an entry's reading stores mood and opens or parks loops", () => {
	const { ctx } = testKernel([journalModule]);
	const e = writeEntry(ctx, {
		text: "Rent and dentist on my mind",
		at: "2026-12-10T02:00:00Z",
		origin: "test",
	});
	const loops = applyEnrichment(ctx, e, reading);
	assert.deepEqual(
		loops.map((l) => l.props.status),
		["open", "parked"],
	);
	assert.equal(loops[1]?.props.nextCheck, null);
	assert.equal(ctx.onto.latest("mind.mood")?.value, 2);
	assert.equal(openLoops(ctx).length, 1);

	const later = writeEntry(ctx, { text: "Booked the dentist", origin: "test" });
	applyEnrichment(ctx, later, { ...reading, loops: [], closes: [loops[0]?.id ?? ""] });
	assert.equal(openLoops(ctx).length, 0);
});

test("loop transitions", () => {
	const base: LoopProps = {
		kind: "todo",
		text: "x",
		status: "open",
		action: null,
		nextCheck: "2026-12-12",
		reason: null,
		entryId: "journal_entry:a",
		createdDay: "2026-12-01",
		closedDay: null,
	};
	const done = transition(base, "done", "2026-12-10");
	assert.equal(done.status, "done");
	assert.equal(done.closedDay, "2026-12-10");
	assert.throws(() => transition(done, "snooze", "2026-12-10"));
	const reopened = transition(done, "reopen", "2026-12-10");
	assert.equal(reopened.status, "open");
	assert.equal(reopened.closedDay, null);
	assert.equal(transition(base, "park", "2026-12-10").nextCheck, null);
	assert.equal(transition(base, "snooze", "2026-12-10").nextCheck, "2026-12-17");
});

test("due loops become findings that resolve when the loop closes", () => {
	const { ctx } = testKernel([journalModule]);
	const e = writeEntry(ctx, { text: "dentist", at: "2026-12-01T02:00:00Z", origin: "test" });
	const [loop] = applyEnrichment(ctx, e, {
		...reading,
		loops: [reading.loops[0] as (typeof reading.loops)[0]],
	});
	assert.ok(loop);
	reviewLoops(ctx, "2026-12-11");
	assert.equal(ctx.insights.list().length, 0);
	reviewLoops(ctx, "2026-12-12");
	assert.equal(ctx.insights.list().length, 1);
	saveLoop(ctx, loop, transition(loop.props, "done", "2026-12-12"));
	assert.equal(ctx.insights.list().length, 0);
});

test("weekly review only when a loop is two weeks old", () => {
	const { ctx } = testKernel([journalModule]);
	const e = writeEntry(ctx, { text: "x", at: "2026-12-01T02:00:00Z", origin: "test" });
	applyEnrichment(ctx, e, { ...reading, loops: [reading.loops[0] as (typeof reading.loops)[0]] });
	assert.equal(weeklyLoopReview(ctx, addDays("2026-12-01", 13), "2026-W50"), false);
	assert.equal(weeklyLoopReview(ctx, addDays("2026-12-01", 14), "2026-W51"), true);
});

test("notion payload splits long text and maps properties", () => {
	const props = {
		at: "2026-12-10T02:00:00Z",
		day: "2026-12-10",
		text: `${"a".repeat(4500)}\n\nsecond`,
		mood: 4,
		energy: null,
		themes: ["work", "a,b"],
		people: [],
		places: [],
		summary: "A day",
		enriched: true,
		origin: "test",
		docId: null,
	};
	const p = notionCreatePayload(props, "db1");
	assert.equal(p.parent.database_id, "db1");
	assert.equal(p.children.length, 4);
	assert.equal(p.children[0]?.paragraph.rich_text[0]?.text.content.length, 2000);
	assert.equal(p.properties.Mood.number, 4);
	assert.deepEqual(p.properties.Themes.multi_select, [{ name: "work" }, { name: "a b" }]);
	assert.notEqual(notionHash(props), notionHash({ ...props, mood: 3 }));
});
