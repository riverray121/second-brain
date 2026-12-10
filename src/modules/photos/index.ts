import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { log } from "../../core/log.ts";
import type { BrainModule } from "../../core/module.ts";
import { tool } from "../../core/tool.ts";
import { decide, isCandidate, type Kind } from "./decide.ts";
import { type Asset, type Library, photoKit } from "./helper.ts";

/**
 * Photos: passive capture from the owner's photo library. New photos are classified on this Mac with
 * Vision; a plate of food or a paper document is filed through intake, which reads it as a meal, a
 * receipt, an ID, or whatever it is. Every other photo is looked at locally and left alone: its
 * export is deleted and only the fact that it was looked at is kept.
 */

const SOURCE = "photos.library";
const WATERMARK = "photos.watermark";
const STATS = "photos.stats";
/** The first scan looks back this far, so turning the module on never floods intake. */
const FIRST_LOOKBACK_DAYS = 3;
/** Most photos looked at in one run; the rest wait for the next run. */
const MAX_PER_RUN = 60;

interface Stats {
	lastScan: string;
	looked: number;
	filed: number;
	foodTotal: number;
	documentTotal: number;
}

/** Local wall time of a unix instant in the owner's zone, e.g. `2026-12-10 12:31`. */
export function localTime(unix: number, tz: string): string {
	const p = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		})
			.formatToParts(new Date(unix * 1000))
			.map((x) => [x.type, x.value]),
	);
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

export function noteFor(taken: string, kind: Kind, label: string): string {
	return kind === "food"
		? `Photo from the owner's photo library, taken ${taken}; Vision found "${label}" in it. If it shows a meal or a dish, it is most likely something the owner ate at that time.`
		: `Photo from the owner's photo library, taken ${taken}; Vision labeled it "${label}" and it carries printed text.`;
}

/**
 * Looks at the given assets that were not looked at before, files the food and document photos, and
 * records every one so none is looked at twice. `only` keeps one kind.
 */
async function fileAssets(
	ctx: Ctx,
	lib: Library,
	assets: Asset[],
	only?: Kind,
): Promise<{ looked: Asset[]; filed: Kind[]; failed: string[] }> {
	const seen = ctx.db.prepare("SELECT 1 FROM raw WHERE source = ? AND external_id = ?");
	const fresh = assets
		.filter((a) => isCandidate(a) && !seen.get(SOURCE, a.id))
		.slice(0, MAX_PER_RUN);
	if (fresh.length === 0) return { looked: [], filed: [], failed: [] };
	const dir = join(ctx.cfg.paths.data, "cache", "photos", String(Date.now()));
	mkdirSync(dir, { recursive: true });
	const files = await lib.export(
		dir,
		fresh.map((a) => a.id),
	);
	const paths = [...files.values()].flatMap((f) => ("path" in f ? [f.path] : []));
	const classes = await lib.classify(paths);
	const filed: Kind[] = [];
	const failed: string[] = [];
	const tz = ctx.cfg.owner.timezone;
	for (const a of fresh) {
		const f = files.get(a.id);
		const c = f && "path" in f ? classes.find((x) => x.path === f.path) : undefined;
		// One unreadable photo (an iCloud download that failed, a damaged file) is recorded and skipped,
		// so it never blocks every later run.
		const problem = !f ? "not exported" : "error" in f ? f.error : !c ? "not classified" : c.error;
		if (problem || !f || !("path" in f) || !c) {
			failed.push(a.filename);
			log.warn("photo skipped", { id: a.id, filename: a.filename, error: problem });
			ctx.raw.put(SOURCE, "asset", a.id, {
				taken: a.taken,
				filename: a.filename,
				filed: null,
				error: problem,
			});
			continue;
		}
		const d = decide(c);
		const keep = d && (!only || d.kind === only) ? d : null;
		if (keep) {
			// The export is a JPEG whatever the original was; the vault types files by extension.
			const filename = `${a.filename.replace(/\.[^.]+$/, "") || "photo"}.jpeg`;
			ctx.ingest(f.path, {
				origin: "photos",
				filename,
				note: noteFor(localTime(a.taken, tz), keep.kind, keep.label),
			});
			filed.push(keep.kind);
		}
		ctx.raw.put(SOURCE, "asset", a.id, {
			taken: a.taken,
			filename: a.filename,
			filed: keep?.kind ?? null,
			labels: c.labels.slice(0, 5),
		});
	}
	// Ingest copied what it kept into the vault; the exports are not needed any more.
	rmSync(dir, { recursive: true, force: true });
	return { looked: fresh, filed, failed };
}

export async function scan(ctx: Ctx, lib: Library, now = new Date()): Promise<string> {
	const since =
		ctx.kv.get<number | null>(WATERMARK, null) ??
		now.getTime() / 1000 - FIRST_LOOKBACK_DAYS * 86_400;
	const assets = await lib.recent(since, 500);
	const r = await fileAssets(ctx, lib, assets);
	// The watermark moves past what was looked at (and the screenshots and videos before it), so a
	// capped run continues where it stopped.
	const lastLooked = r.looked.at(-1);
	const candidates = assets.filter(isCandidate);
	const lookedAll = r.looked.length >= candidates.length;
	const next = lookedAll ? assets.at(-1)?.taken : lastLooked?.taken;
	if (next !== undefined) ctx.kv.set(WATERMARK, next);
	const food = r.filed.filter((k) => k === "food").length;
	const prev = ctx.kv.get<Stats>(STATS, {
		lastScan: "",
		looked: 0,
		filed: 0,
		foodTotal: 0,
		documentTotal: 0,
	});
	ctx.kv.set(STATS, {
		lastScan: now.toISOString(),
		looked: r.looked.length,
		filed: r.filed.length,
		foodTotal: prev.foodTotal + food,
		documentTotal: prev.documentTotal + r.filed.length - food,
	});
	return r.looked.length
		? `looked at ${r.looked.length} new photo(s), filed ${r.filed.length} (${food} food)${
				r.failed.length ? `, ${r.failed.length} unreadable` : ""
			}`
		: "no new photos";
}

/** Files food or document photos taken between two local dates, inclusive. */
export async function importRange(
	ctx: Ctx,
	lib: Library,
	from: string,
	to: string,
	only?: Kind,
): Promise<string> {
	const start = new Date(`${from}T00:00:00Z`).getTime() / 1000 - 14 * 3600;
	const end = new Date(`${to}T23:59:59Z`).getTime() / 1000 + 14 * 3600;
	const tz = ctx.cfg.owner.timezone;
	const day = (unix: number) => localTime(unix, tz).slice(0, 10);
	const assets = (await lib.recent(start, 5000)).filter(
		(a) => a.taken <= end && day(a.taken) >= from && day(a.taken) <= to,
	);
	const r = await fileAssets(ctx, lib, assets, only);
	const left = assets.filter(isCandidate).length - r.looked.length;
	return `looked at ${r.looked.length} photo(s) from ${from} to ${to}, filed ${r.filed.length}${
		left > 0 ? `; ${left} not looked at yet, call again for the rest` : ""
	}`;
}

export const photosModule: BrainModule = {
	id: "photos",
	title: "Photos",
	description: "Files food and document photos from the owner's photo library without being asked.",
	icon: "camera",
	jobs: (ctx) => [
		{
			id: "photos.scan",
			schedule: { every: 30 },
			run: () => scan(ctx, photoKit(ctx.cfg.paths.data)),
		},
	],
	tools: (server, ctx) => {
		tool(
			server,
			"photos_scan",
			"Looks at new photos in the owner's library now and files the food and document ones.",
			{},
			() => scan(ctx, photoKit(ctx.cfg.paths.data)),
		);
		tool(
			server,
			"photos_import",
			`Files food or document photos from the owner's library taken between two dates (YYYY-MM-DD, inclusive), at most ${MAX_PER_RUN} per call. Use when the owner asks to log past meals or find old receipts.`,
			{
				from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
				to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
				label: z.enum(["food", "document"]).optional(),
			},
			({ from, to, label }) => importRange(ctx, photoKit(ctx.cfg.paths.data), from, to, label),
		);
	},
	connections: (ctx) => {
		const s = ctx.kv.get<Stats | null>(STATS, null);
		return [
			{
				id: "photos-library",
				label: "Photos library",
				status: s ? "connected" : "available",
				detail: s
					? `Every 30 minutes new photos are looked at on this Mac; ${s.foodTotal} meal and ${s.documentTotal} document photo(s) filed so far. Other photos are never kept.`
					: "Food and document photos you take on your iPhone would be filed on their own, with nothing to send.",
				steps: [
					"Keep iCloud Photos on for the Photos library on the host Mac.",
					'The first scan asks on the host Mac\'s screen for "node" to access Photos: click Allow (or Allow Full Access).',
				],
			},
		];
	},
	brief: async (ctx) => {
		const s = ctx.kv.get<Stats | null>(STATS, null);
		return s
			? `Photos last scanned ${s.lastScan}; ${s.foodTotal} meal and ${s.documentTotal} document photo(s) filed in total.`
			: "Photos not scanned yet.";
	},
};
