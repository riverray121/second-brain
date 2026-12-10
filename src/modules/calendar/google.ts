import { z } from "zod";
import { secret } from "../../core/env.ts";

/**
 * Read-only Google Calendar client on the owner's Google grant (`calendar.events.readonly`). That
 * scope reads events but not the calendar list, so calendars are named: `primary` plus any ids in
 * CALENDAR_IDS.
 */

const API = "https://www.googleapis.com/calendar/v3";

let cached: { token: string; until: number } | null = null;

export function googleReady(): boolean {
	return Boolean(
		secret("GMAIL_CLIENT_ID") && secret("GMAIL_CLIENT_SECRET") && secret("GMAIL_REFRESH_TOKEN"),
	);
}

export function calendarIds(): string[] {
	const extra = (secret("CALENDAR_IDS") ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return ["primary", ...extra.filter((id) => id !== "primary")];
}

async function accessToken(): Promise<string> {
	if (cached && cached.until > Date.now() + 60_000) return cached.token;
	const res = await fetch("https://oauth2.googleapis.com/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: secret("GMAIL_CLIENT_ID") ?? "",
			client_secret: secret("GMAIL_CLIENT_SECRET") ?? "",
			refresh_token: secret("GMAIL_REFRESH_TOKEN") ?? "",
			grant_type: "refresh_token",
		}),
		signal: AbortSignal.timeout(20_000),
	});
	if (!res.ok) throw new Error(`google token refresh ${res.status}: ${await res.text()}`);
	const body = z
		.object({ access_token: z.string(), expires_in: z.number(), scope: z.string() })
		.parse(await res.json());
	if (!body.scope.includes("calendar"))
		throw new Error(`the Google grant has no calendar scope (has: ${body.scope})`);
	cached = { token: body.access_token, until: Date.now() + body.expires_in * 1000 };
	return cached.token;
}

const When = z.object({
	dateTime: z.string().optional(),
	date: z.string().optional(),
	timeZone: z.string().optional(),
});

export const GoogleEvent = z.object({
	id: z.string(),
	status: z.string().optional(),
	summary: z.string().optional(),
	location: z.string().optional(),
	start: When.optional(),
	end: When.optional(),
	attendees: z.array(z.object({}).passthrough()).optional(),
	htmlLink: z.string().optional(),
	recurringEventId: z.string().optional(),
});
export type GoogleEvent = z.infer<typeof GoogleEvent>;

/** Every event instance (recurring events expanded) in a window, following pages. */
export async function listEvents(
	calendarId: string,
	timeMin: string,
	timeMax: string,
): Promise<GoogleEvent[]> {
	const out: GoogleEvent[] = [];
	let page: string | undefined;
	do {
		const q = new URLSearchParams({
			singleEvents: "true",
			orderBy: "startTime",
			maxResults: "250",
			timeMin,
			timeMax,
			...(page ? { pageToken: page } : {}),
		});
		const res = await fetch(`${API}/calendars/${encodeURIComponent(calendarId)}/events?${q}`, {
			headers: { authorization: `Bearer ${await accessToken()}` },
			signal: AbortSignal.timeout(30_000),
		});
		if (!res.ok)
			throw new Error(`calendar ${calendarId} ${res.status}: ${(await res.text()).slice(0, 300)}`);
		const body = z
			.object({ items: z.array(GoogleEvent).optional(), nextPageToken: z.string().optional() })
			.parse(await res.json());
		out.push(...(body.items ?? []));
		page = body.nextPageToken;
	} while (page);
	return out;
}
