import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { BrainModule } from "../../core/module.ts";
import { addDays, nowIso } from "../../core/time.ts";
import { tool } from "../../core/tool.ts";
import { dot, empty, hero, html, page, rows, section, shortDate } from "../../ui/kit.ts";
import {
	type CalendarEvent,
	type EventProps,
	eventFindings,
	eventKey,
	eventsBetween,
	KIND_TONE,
	mapEvent,
	SOURCE,
	whenText,
} from "./events.ts";
import { calendarIds, GoogleEvent, googleReady, listEvents } from "./google.ts";

/** Calendar: the owner's Google Calendar, read-only, as `event` entities that other modules can see. */

const BACK_DAYS = 30;
const AHEAD_DAYS = 90;

/** Pulls the window for every calendar, replaces its events, and updates findings. */
export async function syncCalendar(ctx: Ctx): Promise<string> {
	const today = ctx.today();
	const from = addDays(today, -BACK_DAYS);
	const to = addDays(today, AHEAD_DAYS);
	let stored = 0;
	let removed = 0;
	for (const calendar of calendarIds()) {
		const items = await listEvents(calendar, `${from}T00:00:00Z`, `${to}T23:59:59Z`);
		const seen = new Set<string>();
		for (const g of items) {
			const raw = ctx.raw.put(SOURCE, "event", eventKey(calendar, g.id), g);
			const props = mapEvent(g, calendar, ctx.cfg.owner.timezone);
			if (!props) continue;
			const key = eventKey(calendar, g.id);
			seen.add(`event:${key}`);
			if (raw.changed || !ctx.onto.get(`event:${key}`)) {
				ctx.onto.upsert<EventProps>({
					type: "event",
					key,
					title: props.title,
					props,
					source: SOURCE,
				});
				stored++;
			}
		}
		// Anything in the window Google no longer returns was cancelled or deleted.
		for (const e of eventsBetween(ctx, from, to)) {
			if (e.props.calendar === calendar && !seen.has(e.id)) {
				ctx.onto.remove(e.id);
				removed++;
			}
		}
	}
	ctx.kv.set("calendar.lastSync", nowIso());
	const raised = updateFindings(ctx);
	return `${stored} event(s) stored, ${removed} removed, ${raised} finding(s) open`;
}

function updateFindings(ctx: Ctx): number {
	const today = ctx.today();
	const health = ctx.insights.list({ module: "health" }).map((i) => ({ title: i.title }));
	const found = eventFindings(eventsBetween(ctx, today, addDays(today, 3)), today, health);
	for (const f of found) ctx.insights.raise(f);
	ctx.insights.resolveMissing("calendar.", new Set(found.map((f) => f.key)));
	return found.length;
}

function dayLabel(day: string, today: string): string {
	if (day === today) return "Today";
	if (day === addDays(today, 1)) return "Tomorrow";
	return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
		weekday: "long",
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});
}

function agenda(ctx: Ctx, events: CalendarEvent[]) {
	const today = ctx.today();
	const days = [...new Set(events.map((e) => e.props.day))];
	return days.map((day) =>
		section(
			dayLabel(day, today),
			rows(
				events
					.filter((e) => e.props.day === day)
					.map((e) => ({
						lead: dot(KIND_TONE[e.props.kind]),
						title: e.props.title,
						...(e.props.location ? { sub: e.props.location } : {}),
						right: whenText(e.props),
						...(e.props.kind !== "other" ? { rightSub: e.props.kind } : {}),
						...(e.props.htmlLink ? { href: e.props.htmlLink } : {}),
					})),
			),
		),
	);
}

function compact(e: CalendarEvent): Record<string, unknown> {
	return {
		id: e.id,
		day: e.props.day,
		time: e.props.time,
		allDay: e.props.allDay,
		title: e.props.title,
		location: e.props.location,
		kind: e.props.kind,
		attendees: e.props.attendees,
	};
}

export const calendarModule: BrainModule = {
	id: "calendar",
	title: "Calendar",
	description:
		"Reads the owner's Google Calendar so appointments, trips, and bills inform everything else.",
	icon: "admin",
	nav: 7,
	jobs: (ctx) => [
		{
			id: "calendar.sync",
			schedule: { every: 30 },
			enabled: googleReady,
			run: () => syncCalendar(ctx),
		},
	],
	tools: (server, ctx) => {
		tool(
			server,
			"calendar_events",
			"Calendar events between two dates (YYYY-MM-DD, the owner's days), optionally only those whose title or location contains `query`.",
			{ from: z.string(), to: z.string(), query: z.string().optional() },
			({ from, to, query }) =>
				eventsBetween(ctx, from, to)
					.filter(
						(e) =>
							!query ||
							`${e.props.title} ${e.props.location ?? ""}`
								.toLowerCase()
								.includes(query.toLowerCase()),
					)
					.map(compact),
		);
		tool(
			server,
			"calendar_next",
			"The next n calendar events from today.",
			{ n: z.number().int().min(1).max(50).optional() },
			({ n }) => {
				const now = ctx.today();
				return eventsBetween(ctx, now, addDays(now, AHEAD_DAYS))
					.filter((e) => e.props.allDay || e.props.start >= new Date().toISOString())
					.slice(0, n ?? 10)
					.map(compact);
			},
		);
	},
	routes: (app, ctx) => {
		app.get("/", (c) => {
			const today = ctx.today();
			const events = eventsBetween(ctx, today, addDays(today, 13));
			const last = ctx.kv.get<string | null>("calendar.lastSync", null);
			const body = html`
				${hero("Calendar", {
					eyebrow: "Next 14 days",
					lede: events.length
						? `${events.length} event${events.length === 1 ? "" : "s"} coming up.`
						: "Nothing on the calendar for the next two weeks.",
				})}
				${
					events.length
						? agenda(ctx, events)
						: googleReady()
							? empty(
									"A clear two weeks",
									last
										? `Last checked ${shortDate(last.slice(0, 10), today)}.`
										: "The first sync runs within 30 minutes.",
								)
							: empty(
									"Calendar not connected",
									"It reads your Google Calendar once the Google grant is in .env.",
									{ label: "Connections", href: "/connections" },
								)
				}`;
			return c.html(page(ctx, { title: "Calendar", active: "/calendar", body }));
		});
	},
	home: async (ctx) => {
		const today = ctx.today();
		const now = new Date().toISOString();
		const next = eventsBetween(ctx, today, addDays(today, 1)).find(
			(e) => e.props.allDay || (e.props.end ?? e.props.start) >= now,
		);
		if (!next) return null;
		return {
			title: "Next up",
			href: "/calendar",
			headline: next.props.title,
			detail: `${next.props.day === today ? "Today" : "Tomorrow"}, ${whenText(next.props)}${next.props.location ? ` · ${next.props.location}` : ""}`,
			tone: KIND_TONE[next.props.kind],
		};
	},
	brief: async (ctx) => {
		if (!googleReady()) return "Calendar not connected.";
		const today = ctx.today();
		const events = eventsBetween(ctx, today, addDays(today, 6));
		if (events.length === 0) return `No events from ${today} to ${addDays(today, 6)}.`;
		return events
			.map(
				(e) =>
					`${e.props.day} ${whenText(e.props)}: ${e.props.title}${e.props.kind !== "other" ? ` (${e.props.kind})` : ""}`,
			)
			.join("\n");
	},
	connections: (ctx) => {
		const job = ctx.scheduler.status().find((j) => j.id === "calendar.sync");
		const synced = job?.lastStatus === "ok";
		return [
			{
				id: "google-calendar",
				label: "Google Calendar",
				status: !googleReady()
					? "available"
					: job?.lastStatus === "failed"
						? "error"
						: synced
							? "connected"
							: "available",
				detail: !googleReady()
					? "Reads your calendar so appointments, trips, and bills inform findings."
					: job?.lastStatus === "failed"
						? `Last sync failed: ${job.lastError ?? "unknown error"}`
						: synced
							? `Reads ${calendarIds().join(", ")} every 30 minutes, 30 days back to 90 days ahead. Read-only.`
							: "Waiting for the first sync.",
				steps: [
					"Put `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, and `GMAIL_REFRESH_TOKEN` (a Google grant that includes `calendar.events.readonly`) in `.env`.",
					"To read calendars other than your primary one, add their ids to `CALENDAR_IDS` (comma-separated).",
				],
			},
		];
	},
	rebuild: async (ctx) => {
		ctx.onto.deleteBySource(SOURCE);
		let n = 0;
		for (const r of ctx.raw.iterate(SOURCE, "event")) {
			const calendar = r.externalId.slice(0, r.externalId.lastIndexOf(":"));
			const props = mapEvent(GoogleEvent.parse(r.payload), calendar, ctx.cfg.owner.timezone);
			if (!props) continue;
			ctx.onto.upsert<EventProps>({
				type: "event",
				key: r.externalId,
				title: props.title,
				props,
				source: SOURCE,
			});
			n++;
		}
		return `rebuilt ${n} event(s)`;
	},
};
