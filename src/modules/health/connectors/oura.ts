import type { Ctx } from "../../../core/context.ts";
import { tx } from "../../../core/db.ts";
import { requireSecret, secret } from "../../../core/env.ts";
import { addDays } from "../../../core/time.ts";
import { SOURCES } from "../metrics.ts";
import { writeDay } from "../store.ts";

/**
 * Oura API v2 with a personal access token (OURA_TOKEN). Each collection's documents go to the raw
 * layer by id; `applyOura` turns one document into day values, so `rebuild` replays the same path.
 */

const BASE = "https://api.ouraring.com/v2/usercollection";
const COLLECTIONS = [
	"daily_sleep",
	"sleep",
	"daily_readiness",
	"daily_activity",
	"daily_spo2",
] as const;
type Collection = (typeof COLLECTIONS)[number];

export const ouraReady = () => Boolean(secret("OURA_TOKEN"));

async function fetchAll(
	collection: Collection,
	start: string,
	end: string,
): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	let next: string | null = null;
	do {
		const url = new URL(`${BASE}/${collection}`);
		url.searchParams.set("start_date", start);
		url.searchParams.set("end_date", end);
		if (next) url.searchParams.set("next_token", next);
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${requireSecret("OURA_TOKEN")}` },
			signal: AbortSignal.timeout(30_000),
		});
		if (!res.ok)
			throw new Error(`oura ${collection} ${res.status}: ${(await res.text()).slice(0, 300)}`);
		const body = (await res.json()) as {
			data?: Record<string, unknown>[];
			next_token?: string | null;
		};
		out.push(...(body.data ?? []));
		next = body.next_token ?? null;
	} while (next);
	return out;
}

const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Day values from one Oura document. */
export function ouraDays(
	collection: string,
	d: Record<string, unknown>,
): { metric: string; day: string; value: number }[] {
	const day = typeof d.day === "string" ? d.day : null;
	if (!day) return [];
	const out: { metric: string; day: string; value: number }[] = [];
	const put = (metric: string, v: number | null) => {
		if (v !== null) out.push({ metric, day, value: v });
	};
	switch (collection) {
		case "daily_sleep":
			put("sleep.score", n(d.score));
			break;
		case "sleep": {
			// Naps and rest periods are separate documents; only the main sleep describes the night.
			if (d.type !== "long_sleep") break;
			const h = (v: unknown) => (n(v) === null ? null : (n(v) as number) / 3600);
			put("sleep.asleep", h(d.total_sleep_duration));
			put("sleep.inbed", h(d.time_in_bed));
			put("sleep.deep", h(d.deep_sleep_duration));
			put("sleep.rem", h(d.rem_sleep_duration));
			put("sleep.core", h(d.light_sleep_duration));
			put("sleep.awake", h(d.awake_time));
			put("hrv.rmssd", n(d.average_hrv));
			put("hr.sleep_low", n(d.lowest_heart_rate));
			put("resp.rate", n(d.average_breath));
			break;
		}
		case "daily_readiness":
			put("readiness.score", n(d.score));
			put("temp.deviation", n(d.temperature_deviation));
			break;
		case "daily_activity":
			put("activity.steps", n(d.steps));
			put("activity.active_kcal", n(d.active_calories));
			break;
		case "daily_spo2":
			put("spo2.avg", n((d.spo2_percentage as { average?: unknown } | null)?.average));
			break;
	}
	return out;
}

export function applyOura(
	ctx: Ctx,
	collection: string,
	doc: Record<string, unknown>,
	rawId: number,
): void {
	for (const d of ouraDays(collection, doc)) writeDay(ctx, { ...d, source: SOURCES.oura, rawId });
}

/** Pulls the last 10 days (Oura revises recent nights), or 2 years on the first run. */
export async function syncOura(ctx: Ctx): Promise<string> {
	const first = ctx.kv.get<string | null>("health.oura.synced", null) === null;
	const end = addDays(ctx.today(), 1);
	const start = addDays(ctx.today(), first ? -730 : -10);
	let docs = 0;
	for (const c of COLLECTIONS) {
		const list = await fetchAll(c, start, end);
		tx(ctx.db, () => {
			for (const d of list) {
				const id = typeof d.id === "string" ? d.id : `${c}-${String(d.day)}`;
				const { id: rawId } = ctx.raw.put(SOURCES.oura, c, id, d);
				applyOura(ctx, c, d, rawId);
			}
		});
		docs += list.length;
	}
	ctx.kv.set("health.oura.synced", new Date().toISOString());
	return `oura: ${docs} documents from ${start}`;
}
