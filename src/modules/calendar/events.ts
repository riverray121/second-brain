import type { Ctx } from "../../core/context.ts";
import type { InsightInput } from "../../core/insights.ts";
import type { Tone } from "../../core/module.ts";
import type { Entity } from "../../core/ontology.ts";
import { addDays, daysBetween, localParts } from "../../core/time.ts";
import type { GoogleEvent } from "./google.ts";

/** Calendar events as `event` entities, their kinds, and the findings they raise. */

export const SOURCE = "calendar.google";

export type EventKind = "medical" | "travel" | "money" | "work" | "social" | "other";

export interface EventProps {
	/** ISO instant for timed events; YYYY-MM-DD for all-day events. */
	start: string;
	end: string | null;
	allDay: boolean;
	/** The owner's local date the event starts on. */
	day: string;
	/** Local HH:MM for timed events. */
	time: string | null;
	/** Sorts events of one day: all-day first, then by local time. */
	sortKey: string;
	title: string;
	location: string | null;
	calendar: string;
	attendees: number;
	status: string;
	htmlLink: string | null;
	recurring: boolean;
	kind: EventKind;
	[k: string]: unknown;
}

export type CalendarEvent = Entity<EventProps>;

/** Checked in order; the first kind whose pattern matches the title or location wins. */
const KIND_RULES: [EventKind, RegExp][] = [
	[
		"medical",
		/\b(doctor|dr\.?|dentist|dental|clinic|hospital|checkup|check-up|physio|therapy|therapist|blood test|lab work|appointment at)\b|醫院|診所|牙醫|看診|健檢|體檢/i,
	],
	["travel", /\b(flight|airport|hotel|check-in|train|hsr|boarding|airbnb)\b|航班|機場|高鐵|飯店/i],
	["money", /\b(bill|rent|payment|pay|tax|taxes|invoice|bank)\b|繳費|房租|稅/i],
	[
		"work",
		/\b(interview|intro call|meeting|standup|stand-up|sync|onboarding|1:1|one on one|recruiter|screen)\b|面試|會議/i,
	],
	[
		"social",
		/\b(dinner|lunch|brunch|drinks|party|birthday|coffee with|hangout|date|wedding)\b|聚餐|生日/i,
	],
];

export function kindOf(title: string, location: string | null): EventKind {
	const text = `${title} ${location ?? ""}`;
	for (const [kind, re] of KIND_RULES) if (re.test(text)) return kind;
	return "other";
}

const FLIGHT = /\b(flight|airport|boarding)\b|航班|機場/i;

export function isFlight(e: { title: string; location: string | null }): boolean {
	return FLIGHT.test(`${e.title} ${e.location ?? ""}`);
}

/** Maps one Google event instance to entity props. Returns null for cancelled or undated events. */
export function mapEvent(g: GoogleEvent, calendar: string, tz: string): EventProps | null {
	if (g.status === "cancelled") return null;
	const title = g.summary?.trim() || "(no title)";
	const location = g.location?.trim() || null;
	const base = {
		title,
		location,
		calendar,
		attendees: g.attendees?.length ?? 0,
		status: g.status ?? "confirmed",
		htmlLink: g.htmlLink ?? null,
		recurring: Boolean(g.recurringEventId),
		kind: kindOf(title, location),
	};
	if (g.start?.date) {
		// All-day dates are calendar dates already; Google's end date is exclusive.
		const end = g.end?.date ? addDays(g.end.date, -1) : null;
		return {
			...base,
			start: g.start.date,
			end: end && end !== g.start.date ? end : null,
			allDay: true,
			day: g.start.date,
			time: null,
			sortKey: `${g.start.date} 00:00`,
		};
	}
	if (!g.start?.dateTime) return null;
	const start = new Date(g.start.dateTime);
	const p = localParts(start, tz);
	const time = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
	return {
		...base,
		start: start.toISOString(),
		end: g.end?.dateTime ? new Date(g.end.dateTime).toISOString() : null,
		allDay: false,
		day: p.day,
		time,
		sortKey: `${p.day} ${time}`,
	};
}

export function eventKey(calendar: string, googleId: string): string {
	return `${calendar}:${googleId}`;
}

/** Events whose day falls in [from, to], in order. */
export function eventsBetween(ctx: Ctx, from: string, to: string): CalendarEvent[] {
	return ctx.onto
		.list<EventProps>("event", {
			since: { path: "$.day", value: from },
			orderBy: "$.sortKey",
			desc: false,
		})
		.filter((e) => e.props.day <= to);
}

export const KIND_TONE: Record<EventKind, Tone> = {
	medical: "alert",
	travel: "accent",
	money: "watch",
	work: "neutral",
	social: "good",
	other: "neutral",
};

export function whenText(e: EventProps): string {
	return e.allDay ? "all day" : (e.time ?? "");
}

/**
 * Findings for events coming up: a medical appointment within 2 days (bring recent labs; the open
 * health findings are listed), a flight within 3 days (check passport and residence permit).
 * Keys name the event, so each is raised once; a finding resolves once its event has passed.
 */
export function eventFindings(
	events: CalendarEvent[],
	today: string,
	healthFindings: { title: string }[],
): InsightInput[] {
	const out: InsightInput[] = [];
	for (const e of events) {
		const days = daysBetween(today, e.props.day);
		if (days < 0) continue;
		const when = `${e.props.day}${e.props.time ? ` at ${e.props.time}` : ""}`;
		if (e.props.kind === "medical" && days <= 2) {
			out.push({
				key: `calendar.medical.${e.key}`,
				module: "calendar",
				level: "digest",
				title: `Appointment with ${e.props.title} on ${e.props.day}`,
				body: `${when}${e.props.location ? `, ${e.props.location}` : ""}. Bring your recent lab results and the questions you want answered.${
					healthFindings.length
						? ` Open health findings to raise: ${healthFindings.map((f) => f.title).join("; ")}.`
						: ""
				}`,
				suggestions: [{ label: "Open Body", href: "/health" }],
				expiresAt: `${addDays(e.props.day, 1)}T00:00:00Z`,
			});
		}
		if (e.props.kind === "travel" && isFlight(e.props) && days <= 3) {
			out.push({
				key: `calendar.flight.${e.key}`,
				module: "calendar",
				level: "digest",
				title: `Flight on ${e.props.day}: ${e.props.title}`,
				body: `${when}. Check that your passport and residence permit (ARC) are valid for the trip and the return.`,
				suggestions: [{ label: "Open Life admin", href: "/admin" }],
				expiresAt: `${addDays(e.props.day, 1)}T00:00:00Z`,
			});
		}
	}
	return out;
}
