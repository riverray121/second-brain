import type { Ctx } from "../../../core/context.ts";
import { tx } from "../../../core/db.ts";
import { requireSecret, secret, setSecret } from "../../../core/env.ts";
import { localDay } from "../../../core/time.ts";
import { SOURCES } from "../metrics.ts";
import { type WorkoutProps, writeWorkout } from "../store.ts";

/**
 * Strava API with OAuth. The owner registers an API application at strava.com/settings/api
 * (STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET), then taps Connect; the refresh token is kept in .env as
 * STRAVA_REFRESH_TOKEN.
 */

export const stravaConfigured = () =>
	Boolean(secret("STRAVA_CLIENT_ID") && secret("STRAVA_CLIENT_SECRET"));
export const stravaReady = () => stravaConfigured() && Boolean(secret("STRAVA_REFRESH_TOKEN"));

export function stravaAuthorizeUrl(ctx: Ctx): string {
	const u = new URL("https://www.strava.com/oauth/authorize");
	u.searchParams.set("client_id", requireSecret("STRAVA_CLIENT_ID"));
	u.searchParams.set("redirect_uri", ctx.url("/health/connect/strava/callback"));
	u.searchParams.set("response_type", "code");
	u.searchParams.set("approval_prompt", "auto");
	u.searchParams.set("scope", "activity:read_all");
	return u.toString();
}

async function token(
	body: Record<string, string>,
): Promise<{ access_token: string; refresh_token: string }> {
	const res = await fetch("https://www.strava.com/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_id: requireSecret("STRAVA_CLIENT_ID"),
			client_secret: requireSecret("STRAVA_CLIENT_SECRET"),
			...body,
		}),
		signal: AbortSignal.timeout(30_000),
	});
	if (!res.ok) throw new Error(`strava token ${res.status}: ${(await res.text()).slice(0, 300)}`);
	return (await res.json()) as { access_token: string; refresh_token: string };
}

export async function stravaExchange(code: string): Promise<void> {
	const t = await token({ code, grant_type: "authorization_code" });
	setSecret("STRAVA_REFRESH_TOKEN", t.refresh_token);
}

export function stravaWorkout(
	a: Record<string, unknown>,
	tz: string,
): { key: string; props: WorkoutProps } | null {
	const start = typeof a.start_date === "string" ? a.start_date : null;
	if (!start || a.id === undefined) return null;
	const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
	const moving = n(a.moving_time) ?? n(a.elapsed_time) ?? 0;
	const elapsed = n(a.elapsed_time) ?? moving;
	const type =
		typeof a.sport_type === "string"
			? a.sport_type
			: typeof a.type === "string"
				? a.type
				: "Workout";
	const kj = n(a.kilojoules);
	return {
		key: `strava-${String(a.id)}`,
		props: {
			start: new Date(start).toISOString(),
			end: new Date(new Date(start).getTime() + elapsed * 1000).toISOString(),
			day: localDay(start, tz),
			type,
			name: typeof a.name === "string" ? a.name : type,
			durationMin: Math.round((moving / 60) * 10) / 10,
			distanceKm: n(a.distance) === null ? null : (n(a.distance) as number) / 1000,
			// Strava's kilojoules are mechanical work; at the usual ~24% efficiency they equal kcal burned.
			activeKcal: n(a.calories) ?? kj,
			avgHr: n(a.average_heartrate),
			maxHr: n(a.max_heartrate),
			source: SOURCES.strava,
		},
	};
}

/** Pulls activities since the last sync (two years on the first run). */
export async function syncStrava(ctx: Ctx): Promise<string> {
	const t = await token({
		refresh_token: requireSecret("STRAVA_REFRESH_TOKEN"),
		grant_type: "refresh_token",
	});
	if (t.refresh_token !== secret("STRAVA_REFRESH_TOKEN"))
		setSecret("STRAVA_REFRESH_TOKEN", t.refresh_token);
	const since = ctx.kv.get<number>(
		"health.strava.after",
		Math.floor(Date.now() / 1000) - 730 * 86_400,
	);
	let page = 1;
	let count = 0;
	let newest = since;
	for (;;) {
		const url = `https://www.strava.com/api/v3/athlete/activities?after=${since - 86_400}&per_page=100&page=${page}`;
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${t.access_token}` },
			signal: AbortSignal.timeout(30_000),
		});
		if (!res.ok)
			throw new Error(`strava activities ${res.status}: ${(await res.text()).slice(0, 300)}`);
		const list = (await res.json()) as Record<string, unknown>[];
		if (list.length === 0) break;
		tx(ctx.db, () => {
			for (const a of list) {
				const { id: rawId } = ctx.raw.put(SOURCES.strava, "activity", String(a.id), a);
				const w = stravaWorkout(a, ctx.cfg.owner.timezone);
				if (!w) continue;
				writeWorkout(ctx, w.key, w.props, rawId);
				newest = Math.max(newest, Math.floor(new Date(w.props.start).getTime() / 1000));
				count++;
			}
		});
		page++;
	}
	ctx.kv.set("health.strava.after", newest);
	return `strava: ${count} activities`;
}
