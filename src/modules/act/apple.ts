import { errorMessage } from "../../core/log.ts";
import type { Exec } from "./exec.ts";

/**
 * Apple Reminders and Calendar through osascript. Every value reaches AppleScript as an `argv`
 * item, never inside the script text, so no value can change the script. Dates are passed as
 * numeric parts and assembled in AppleScript, which avoids locale-dependent date parsing.
 */

export const REMINDER_SCRIPT = `on run argv
	set theTitle to item 1 of argv
	set theNotes to item 2 of argv
	set theList to item 3 of argv
	set hasDue to item 4 of argv
	tell application "Reminders"
		if theList is "" then
			set targetList to default list
		else
			set targetList to list theList
		end if
		set props to {name:theTitle}
		if theNotes is not "" then set props to props & {body:theNotes}
		set r to make new reminder at end of reminders of targetList with properties props
		if hasDue is "1" then set due date of r to my mkdate(items 5 thru 10 of argv)
		return name of targetList
	end tell
end run
${mkdate()}`;

export const EVENT_SCRIPT = `on run argv
	set theTitle to item 1 of argv
	set theLocation to item 2 of argv
	set theNotes to item 3 of argv
	set startDate to my mkdate(items 4 thru 9 of argv)
	set endDate to my mkdate(items 10 thru 15 of argv)
	tell application "Calendar"
		set cal to first calendar whose writable is true
		set props to {summary:theTitle, start date:startDate, end date:endDate}
		if theLocation is not "" then set props to props & {location:theLocation}
		if theNotes is not "" then set props to props & {description:theNotes}
		make new event at end of events of cal with properties props
		return name of cal
	end tell
end run
${mkdate()}`;

function mkdate(): string {
	return `on mkdate(p)
	set d to current date
	set day of d to 1
	set year of d to (item 1 of p) as integer
	set month of d to (item 2 of p) as integer
	set day of d to (item 3 of p) as integer
	set hours of d to (item 4 of p) as integer
	set minutes of d to (item 5 of p) as integer
	set seconds of d to (item 6 of p) as integer
	return d
end mkdate`;
}

/** Local wall-clock parts of `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM[:SS]`, as AppleScript argv items. */
export function dateParts(local: string): string[] {
	const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(local.trim());
	if (!m)
		throw new Error(`date must be YYYY-MM-DD or YYYY-MM-DDTHH:MM in local time, got ${local}`);
	return [m[1], m[2], m[3], m[4] ?? "9", m[5] ?? "0", m[6] ?? "0"].map((x) => String(Number(x)));
}

export function reminderArgv(r: {
	title: string;
	notes?: string;
	list?: string;
	due?: string;
}): string[] {
	return [
		r.title,
		r.notes ?? "",
		r.list ?? "",
		r.due ? "1" : "0",
		...(r.due ? dateParts(r.due) : []),
	];
}

export function eventArgv(e: {
	title: string;
	start: string;
	end?: string;
	location?: string;
	notes?: string;
}): string[] {
	const start = dateParts(e.start);
	const end = e.end ? dateParts(e.end) : addHour(start);
	return [e.title, e.location ?? "", e.notes ?? "", ...start, ...end];
}

function addHour(p: string[]): string[] {
	const [y, mo, d, h, mi, s] = p.map(Number) as [number, number, number, number, number, number];
	const t = new Date(Date.UTC(y, mo - 1, d, h + 1, mi, s));
	return [
		t.getUTCFullYear(),
		t.getUTCMonth() + 1,
		t.getUTCDate(),
		t.getUTCHours(),
		t.getUTCMinutes(),
		t.getUTCSeconds(),
	].map(String);
}

export async function osascript(exec: Exec, script: string, argv: string[]): Promise<string> {
	try {
		const { stdout } = await exec("/usr/bin/osascript", ["-e", script, ...argv], {
			timeoutMs: 60_000,
		});
		return stdout.toString("utf8").trim();
	} catch (err) {
		throw new Error(withPermissionHint(errorMessage(err), appOf(script)));
	}
}

function appOf(script: string): string {
	return /tell application "([^"]+)"/.exec(script)?.[1] ?? "the app";
}

/**
 * The first Apple Event from the worker to an app waits on a macOS prompt ("node wants to control
 * Reminders") until someone answers it on the host's screen, so an unanswered prompt looks like a
 * timeout; a refused one is error -1743.
 */
export function withPermissionHint(message: string, app: string): string {
	if (/-1743|not authori[sz]ed/i.test(message))
		return `${message}. macOS refused node control of ${app}: turn it on in System Settings › Privacy & Security › Automation › node › ${app}.`;
	if (/timed out/i.test(message))
		return `${message}. macOS is probably waiting for permission: click OK on "node wants to control ${app}" on the host Mac's screen, then try again.`;
	return message;
}

const CHECKS: { app: string; script: string }[] = [
	{ app: "Reminders", script: 'tell application "Reminders" to return name of default list' },
	{ app: "Calendar", script: 'tell application "Calendar" to return count of calendars' },
];

/**
 * Reads one harmless value from Reminders and Calendar. Run while the owner is at the host's screen,
 * it raises macOS's one-time permission prompts on purpose instead of in the middle of a real action.
 */
export async function checkAppleAccess(
	exec: Exec,
): Promise<{ app: string; ok: boolean; detail: string }[]> {
	const out: { app: string; ok: boolean; detail: string }[] = [];
	for (const c of CHECKS) {
		try {
			out.push({ app: c.app, ok: true, detail: await osascript(exec, c.script, []) });
		} catch (err) {
			out.push({ app: c.app, ok: false, detail: errorMessage(err) });
		}
	}
	return out;
}
