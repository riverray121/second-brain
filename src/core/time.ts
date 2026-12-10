/** Date helpers. Every stored timestamp is ISO UTC; every `day` is the owner's local calendar date. */

export function nowIso(): string {
	return new Date().toISOString();
}

/** YYYY-MM-DD of an instant in a time zone. */
export function localDay(at: Date | string, tz: string): string {
	const d = typeof at === "string" ? new Date(at) : at;
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(d);
}

export interface LocalParts {
	day: string;
	hour: number;
	minute: number;
	/** 0 = Sunday. */
	weekday: number;
	monthDay: number;
}

export function localParts(at: Date, tz: string): LocalParts {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: tz,
		hourCycle: "h23",
		hour: "2-digit",
		minute: "2-digit",
		weekday: "short",
		day: "numeric",
	}).formatToParts(at);
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	return {
		day: localDay(at, tz),
		hour: Number(get("hour")),
		minute: Number(get("minute")),
		weekday: weekdays.indexOf(get("weekday")),
		monthDay: Number(get("day")),
	};
}

/** Adds whole days to a YYYY-MM-DD date. */
export function addDays(day: string, n: number): string {
	const d = new Date(`${day}T12:00:00Z`);
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
	return Math.round(
		(new Date(`${to}T12:00:00Z`).getTime() - new Date(`${from}T12:00:00Z`).getTime()) / 86_400_000,
	);
}

/** First day of the month containing `day`, and of the months around it. */
export function monthStart(day: string, offset = 0): string {
	const d = new Date(`${day.slice(0, 7)}-01T12:00:00Z`);
	d.setUTCMonth(d.getUTCMonth() + offset);
	return d.toISOString().slice(0, 10);
}

export function minutesOfDay(hhmm: string): number {
	const [h, m] = hhmm.split(":").map(Number);
	return (h ?? 0) * 60 + (m ?? 0);
}

/** Whether the local time falls in a window that may wrap past midnight. */
export function inWindow(parts: LocalParts, start: string, end: string): boolean {
	const now = parts.hour * 60 + parts.minute;
	const s = minutesOfDay(start);
	const e = minutesOfDay(end);
	return s <= e ? now >= s && now < e : now >= s || now < e;
}

/** Age in whole years on `day` for a birth date. */
export function ageOn(birthDate: string, day: string): number {
	const [by, bm, bd] = birthDate.split("-").map(Number);
	const [y, m, d] = day.split("-").map(Number);
	if (!by || !bm || !bd || !y || !m || !d) throw new Error(`bad dates ${birthDate} ${day}`);
	return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

/** ISO week name, e.g. 2026-W49, of a YYYY-MM-DD date. */
export function isoWeek(day: string): string {
	const d = new Date(`${day}T12:00:00Z`);
	const dow = (d.getUTCDay() + 6) % 7;
	d.setUTCDate(d.getUTCDate() - dow + 3);
	const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
	const week =
		1 +
		Math.round(
			((d.getTime() - firstThursday.getTime()) / 86_400_000 -
				3 +
				((firstThursday.getUTCDay() + 6) % 7)) /
				7,
		);
	return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
