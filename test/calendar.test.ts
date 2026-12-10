import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type CalendarEvent,
	eventFindings,
	eventsBetween,
	kindOf,
	mapEvent,
} from "../src/modules/calendar/events.ts";
import { calendarModule } from "../src/modules/calendar/index.ts";
import { testKernel } from "./helpers.ts";

test("timed events map to the owner's local day and time", () => {
	const e = mapEvent(
		{
			id: "a",
			summary: "Dentist",
			start: { dateTime: "2026-12-10T23:30:00-05:00" },
			end: { dateTime: "2026-12-11T00:30:00-05:00" },
			attendees: [{}, {}],
			recurringEventId: "r",
		},
		"primary",
		"Asia/Singapore",
	);
	assert.ok(e);
	assert.equal(e.start, "2026-12-11T04:30:00.000Z");
	assert.equal(e.day, "2026-12-11");
	assert.equal(e.time, "12:30");
	assert.equal(e.allDay, false);
	assert.equal(e.attendees, 2);
	assert.equal(e.recurring, true);
	assert.equal(e.kind, "medical");
});

test("all-day events keep their calendar date in any zone and an exclusive end", () => {
	const one = mapEvent(
		{ id: "b", summary: "Rent due", start: { date: "2026-12-20" }, end: { date: "2026-12-21" } },
		"primary",
		"Pacific/Auckland",
	);
	assert.equal(one?.day, "2026-12-20");
	assert.equal(one?.end, null);
	assert.equal(one?.sortKey, "2026-12-20 00:00");
	assert.equal(one?.kind, "money");
	const trip = mapEvent(
		{ id: "c", summary: "Hotel Tokyo", start: { date: "2026-12-20" }, end: { date: "2026-12-23" } },
		"primary",
		"America/New_York",
	);
	assert.equal(trip?.day, "2026-12-20");
	assert.equal(trip?.end, "2026-12-22");
	assert.equal(
		mapEvent(
			{ id: "d", status: "cancelled", start: { date: "2026-12-20" } },
			"primary",
			"Asia/Singapore",
		),
		null,
	);
});

test("kind rules cover English and Chinese titles", () => {
	assert.equal(kindOf("牙醫 洗牙", null), "medical");
	assert.equal(kindOf("Flight TPE to NRT", null), "travel");
	assert.equal(kindOf("Acme Intro Call - Sam", null), "work");
	assert.equal(kindOf("Dinner with Sam", null), "social");
	assert.equal(kindOf("Pay electricity bill", null), "money");
	assert.equal(kindOf("Pick up dry cleaning", null), "other");
});

function ev(key: string, props: Partial<CalendarEvent["props"]>): CalendarEvent {
	return {
		id: `event:${key}`,
		type: "event",
		key,
		title: props.title ?? "",
		source: "calendar.google",
		createdAt: "",
		updatedAt: "",
		props: {
			start: "",
			end: null,
			allDay: false,
			day: "",
			time: "10:00",
			sortKey: "",
			title: "",
			location: null,
			calendar: "primary",
			attendees: 0,
			status: "confirmed",
			htmlLink: null,
			recurring: false,
			kind: "other",
			...props,
		},
	};
}

test("findings: appointments within 2 days, flights within 3, keyed per event", () => {
	const today = "2026-12-10";
	const found = eventFindings(
		[
			ev("primary:m1", { title: "Dr. Lin", day: "2026-12-12", kind: "medical" }),
			ev("primary:m2", { title: "Dr. Far", day: "2026-12-13", kind: "medical" }),
			ev("primary:f1", { title: "Flight JFK-LHR", day: "2026-12-13", kind: "travel" }),
			ev("primary:h1", { title: "Hotel", day: "2026-12-11", kind: "travel" }),
			ev("primary:old", { title: "Dr. Past", day: "2026-12-09", kind: "medical" }),
		],
		today,
		[{ title: "LDL cholesterol is high" }],
	);
	assert.deepEqual(
		found.map((f) => f.key),
		["calendar.medical.primary:m1", "calendar.flight.primary:f1"],
	);
	assert.match(found[0]?.body ?? "", /LDL cholesterol is high/);
	assert.equal(found[0]?.title, "Appointment with Dr. Lin on 2026-12-12");
});

test("stored events list in order and the module renders and briefs", async () => {
	const k = testKernel([calendarModule]);
	const today = k.ctx.today();
	for (const [id, g] of [
		["x", { id: "x", summary: "Later", start: { dateTime: `${today}T14:00:00+08:00` } }],
		["y", { id: "y", summary: "All day", start: { date: today }, end: { date: today } }],
	] as const) {
		const props = mapEvent(g, "primary", "Asia/Singapore");
		assert.ok(props);
		k.ctx.onto.upsert({
			type: "event",
			key: `primary:${id}`,
			title: props.title,
			props,
			source: "calendar.google",
		});
	}
	assert.deepEqual(
		eventsBetween(k.ctx, today, today).map((e) => e.props.title),
		["All day", "Later"],
	);
	const card = await calendarModule.home?.(k.ctx);
	assert.equal(card?.headline, "All day");
});
