import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import type { Ctx } from "../../core/context.ts";
import { secret } from "../../core/env.ts";
import type { BrainModule, Connection, FileHandler } from "../../core/module.ts";
import { addDays, daysBetween } from "../../core/time.ts";
import type { Doc } from "../../core/vault.ts";
import { hours } from "../../ui/kit.ts";
import { applyApple, readAppleExport } from "./connectors/apple-xml.ts";
import { applyHae, importHae, parseHae } from "./connectors/hae.ts";
import { applyOura, ouraReady, syncOura } from "./connectors/oura.ts";
import {
	stravaAuthorizeUrl,
	stravaConfigured,
	stravaExchange,
	stravaReady,
	stravaWorkout,
	syncStrava,
} from "./connectors/strava.ts";
import {
	applyBodyComposition,
	applyClinicalNote,
	applyLabReport,
	applyVaccinations,
	BodyComposition,
	ClinicalNote,
	healthExtractors,
	LabReport,
	Vaccinations,
} from "./extractors.ts";
import { bodyModel, storeModel } from "./gather.ts";
import { applyRules, monthlyReview } from "./insights.ts";
import { SOURCES } from "./metrics.ts";
import { toneOf } from "./model.ts";
import { labsPage, metricPage, overviewPage, workoutsPage } from "./pages.ts";
import { healthSeries } from "./series.ts";
import { dailyBest, writeWorkout } from "./store.ts";
import { healthTools } from "./tools.ts";

function head(path: string, bytes = 4096): string {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(bytes);
		const n = readSync(fd, buf, 0, bytes, 0);
		return buf.subarray(0, n).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

const isHae = (d: Doc) =>
	d.filename.toLowerCase().endsWith(".json") &&
	(/healthautoexport/i.test(d.filename) || /"(metrics|workouts)"\s*:/.test(head(d.path)));
const isAppleExport = (d: Doc) => {
	const name = d.filename.toLowerCase();
	if (name.endsWith(".zip")) return /export|apple_health/.test(name);
	return name.endsWith(".xml") && /<HealthData/.test(head(d.path, 16_384));
};

function handlers(ctx: Ctx): FileHandler[] {
	return [
		{
			id: "health.hae",
			match: isHae,
			handle: async (doc) => {
				const r = importHae(ctx, JSON.parse(readFileSync(doc.path, "utf8")));
				return {
					kind: "health_export",
					domain: "health",
					title: "Health Auto Export",
					summary: `${r.days} day(s) of health data, ${r.workouts} workout(s)`,
				};
			},
		},
		{
			id: "health.apple",
			match: isAppleExport,
			handle: async (doc) => {
				const r = applyApple(ctx, await readAppleExport(doc.path));
				return {
					kind: "apple_health_export",
					domain: "health",
					title: "Apple Health export",
					summary: `${r.days} day(s) of health data, ${r.workouts} workout(s)`,
					docDate: doc.createdAt.slice(0, 10),
				};
			},
		},
	];
}

function lastFrom(ctx: Ctx, source: string): string | null {
	const r = ctx.db.prepare("SELECT MAX(day) d FROM observation WHERE source = ?").get(source) as
		| { d: string | null }
		| undefined;
	return r?.d ?? null;
}

function connections(ctx: Ctx): Connection[] {
	const fromHae = lastFrom(ctx, SOURCES.hae);
	const fromApple = lastFrom(ctx, SOURCES.apple);
	const fromOura = lastFrom(ctx, SOURCES.oura);
	const fromStrava = lastFrom(ctx, SOURCES.strava);
	const fresh = (d: string | null) => d !== null && daysBetween(d, ctx.today()) <= 3;
	return [
		{
			id: "health-auto-export",
			label: "Apple Health, daily (Health Auto Export)",
			status: fresh(fromHae) ? "connected" : fromHae ? "error" : "available",
			detail: fromHae
				? `Latest data for ${fromHae}.`
				: "Sends sleep, heart, activity, body, and workouts every day without you opening anything.",
			steps: [
				"Install **Health Auto Export** on the iPhone and allow it to read all Health data.",
				`Automations › New › REST API. URL: \`${ctx.url("/health/ingest/hae")}\`. Header: \`Authorization\` = \`Bearer <BRAIN_TOKEN from .env>\`. Format JSON, Aggregation: Days, Period: Last 7 days, include Workouts, sync every hour.`,
				"The iPhone must be on Tailscale. Without it: Automations › New › iCloud Drive, JSON, folder **Second Brain/Inbox**, same settings.",
			],
		},
		{
			id: "apple-health-export",
			label: "Apple Health history (one-time export)",
			status: fromApple ? "connected" : "available",
			detail: fromApple
				? `History imported through ${fromApple}.`
				: "Backfills every year your phone and watch have recorded.",
			steps: [
				"Health app › your picture › **Export All Health Data**.",
				"Save the zip to iCloud Drive › **Second Brain/Inbox**. It is read automatically; large exports take a few minutes.",
			],
		},
		{
			id: "oura",
			label: "Oura ring",
			status: ouraReady() ? (fresh(fromOura) ? "connected" : "error") : "available",
			detail: ouraReady()
				? fromOura
					? `Latest data for ${fromOura}.`
					: "Token set; first sync pending."
				: "Sleep stages, HRV, readiness, temperature.",
			steps: [
				"Create a personal access token at cloud.ouraring.com/personal-access-tokens.",
				"Put it in .env as `OURA_TOKEN=...`. Syncs every 6 hours.",
			],
		},
		{
			id: "strava",
			label: "Strava",
			status: stravaReady() ? "connected" : "available",
			detail: stravaReady()
				? fromStrava
					? `Latest activity ${fromStrava}.`
					: "Connected; first sync pending."
				: "Runs, rides, and every workout logged in Strava.",
			steps: stravaConfigured()
				? ["Open [Connect Strava](/health/connect/strava) and approve."]
				: [
						`Create an API application at strava.com/settings/api. Authorization Callback Domain: \`${new URL(ctx.cfg.server.publicUrl).hostname}\`.`,
						"Put `STRAVA_CLIENT_ID` and `STRAVA_CLIENT_SECRET` in .env.",
						"Open [Connect Strava](/health/connect/strava) and approve.",
					],
		},
		{
			id: "garmin",
			label: "Garmin",
			status: "available",
			detail:
				"Arrives through Apple Health: Garmin Connect writes workouts, steps, heart rate, sleep, and weight there.",
			steps: [
				"Garmin Connect app › More › Settings › Connected Apps › **Apple Health**, turn on every category.",
				"Connect Health Auto Export above.",
			],
		},
		{
			id: "eight-sleep",
			label: "Eight Sleep",
			status: "available",
			detail:
				"Planned. Eight Sleep writes sleep to Apple Health, so it already flows in through Health Auto Export once the Pod is set up.",
			steps: ["Eight Sleep app › Profile › Apple Health › allow writing sleep and heart rate."],
		},
	];
}

async function rebuild(ctx: Ctx): Promise<string> {
	for (const s of Object.values(SOURCES)) ctx.onto.deleteBySource(s);
	let n = 0;
	for (const r of ctx.raw.iterate(SOURCES.hae)) {
		applyHae(ctx, parseHae(r.payload), r.id);
		n++;
	}
	for (const r of ctx.raw.iterate(SOURCES.oura)) {
		applyOura(ctx, r.kind, r.payload as Record<string, unknown>, r.id);
		n++;
	}
	for (const r of ctx.raw.iterate(SOURCES.strava)) {
		const w = stravaWorkout(r.payload as Record<string, unknown>, ctx.cfg.owner.timezone);
		if (w) writeWorkout(ctx, w.key, w.props, r.id);
		n++;
	}
	for (const doc of ctx.vault.list({ kind: "apple_health_export", limit: 1000 })) {
		applyApple(ctx, await readAppleExport(doc.path));
		n++;
	}
	const reapply: [string, (d: Doc) => void][] = [
		["lab_report", (d) => applyLabReport(ctx, d, LabReport.parse(d.data))],
		["clinical_note", (d) => applyClinicalNote(ctx, d, ClinicalNote.parse(d.data))],
		["body_composition", (d) => applyBodyComposition(ctx, d, BodyComposition.parse(d.data))],
		["vaccination_record", (d) => applyVaccinations(ctx, d, Vaccinations.parse(d.data))],
	];
	for (const [kind, apply] of reapply) {
		for (const d of ctx.vault.list({ kind, status: "understood", limit: 10_000 })) {
			if (!d.data) continue;
			apply(d);
			n++;
		}
	}
	storeModel(ctx);
	return `rebuilt health from ${n} raw records and documents`;
}

export const healthModule: BrainModule = {
	dailySeries: healthSeries,
	id: "health",
	title: "Body",
	description:
		"A dated model of the owner's body: sleep, heart, activity, body composition, nutrition intake, and lab results.",
	icon: "body",
	nav: 1,

	handlers,
	extractors: healthExtractors,

	jobs: (ctx) => [
		{ id: "health.oura", schedule: { every: 360 }, enabled: ouraReady, run: () => syncOura(ctx) },
		{
			id: "health.strava",
			schedule: { every: 360 },
			enabled: stravaReady,
			run: () => syncStrava(ctx),
		},
		{
			id: "health.daily",
			schedule: { at: "07:00" },
			run: async () => {
				const model = storeModel(ctx);
				return `body model: ${model.coverage.known}/${model.coverage.total} systems; ${applyRules(ctx, model)} finding(s)`;
			},
		},
		{
			id: "health.review",
			schedule: { at: "09:00", monthDay: 1 },
			run: () => monthlyReview(ctx, storeModel(ctx)),
		},
	],

	tools: (server, ctx) => healthTools(server, ctx, () => connections(ctx)),

	routes: (app, ctx) => {
		app.get("/", (c) => c.html(overviewPage(ctx)));
		app.get("/labs", (c) => c.html(labsPage(ctx)));
		app.get("/workouts", (c) => c.html(workoutsPage(ctx)));
		app.get("/metric/:metric", (c) => c.html(metricPage(ctx, c.req.param("metric"))));
		app.post("/ingest/hae", async (c) => {
			const token = secret("BRAIN_TOKEN");
			if (!token || c.req.header("authorization") !== `Bearer ${token}`)
				return c.text("unauthorized", 401);
			const r = importHae(ctx, await c.req.json());
			return c.json({ ok: true, days: r.days, workouts: r.workouts });
		});
		app.get("/connect/strava", (c) => {
			if (!stravaConfigured())
				return c.text("Set STRAVA_CLIENT_ID and STRAVA_CLIENT_SECRET in .env first.", 400);
			return c.redirect(stravaAuthorizeUrl(ctx));
		});
		app.get("/connect/strava/callback", async (c) => {
			const code = c.req.query("code");
			if (!code) return c.text(`Strava did not approve: ${c.req.query("error") ?? "no code"}`, 400);
			await stravaExchange(code);
			ctx.scheduler.trigger("health.strava").catch(() => undefined);
			return c.redirect("/connections");
		});
	},

	home: async (ctx) => {
		const today = ctx.today();
		const nights = dailyBest(ctx, "sleep.asleep", addDays(today, -13), today);
		const last = nights.at(-1);
		if (!last) {
			return {
				title: "Sleep",
				href: "/connections",
				headline: "Connect",
				detail: "Link Apple Health to track sleep, heart, and activity.",
				tone: "neutral",
			};
		}
		const tone = last.value >= 7 ? "good" : last.value >= 6 ? "watch" : "alert";
		const when = last.day === today ? "Last night" : `Night ending ${last.day.slice(5)}`;
		return {
			title: "Sleep",
			href: "/health",
			headline: hours(last.value),
			detail: when,
			tone,
			spark: nights.map((n) => n.value),
		};
	},

	brief: async (ctx) => {
		const m = bodyModel(ctx);
		const lines = [
			`As of ${m.asOf}. ${m.summary}`,
			[
				m.age !== null && `age ${m.age}`,
				m.weightKg && `weight ${m.weightKg.toFixed(1)} kg`,
				m.bmi && `BMI ${m.bmi}`,
				m.tdeeKcal && `est. ${m.tdeeKcal} kcal/day burned`,
			]
				.filter(Boolean)
				.join(", "),
		];
		for (const s of m.systems) {
			const detail = s.metrics
				.filter((x) => x.avg7 !== null || x.latest)
				.map(
					(x) =>
						`${x.label} ${x.avg7 !== null ? `7d avg ${x.avg7.toFixed(1)}` : `latest ${x.latest?.value.toFixed(1)} (${x.latest?.day})`}${x.unit ? ` ${x.unit}` : ""}${x.note ? ` (${x.note})` : ""}`,
				)
				.join("; ");
			const labs = s.labs
				?.filter((l) => l.status !== "normal" && l.status !== "unknown")
				.map(
					(l) =>
						`${l.label} ${l.status} ${l.latest.value} ${l.latest.unit ?? ""} (${l.latest.day})`,
				)
				.join("; ");
			lines.push(
				`- ${s.title} [${toneOf(s.status)}]: ${s.headline}. ${detail}${labs ? ` Out of range: ${labs}.` : ""}${s.gap ? ` Gap: ${s.gap}` : ""}`,
			);
		}
		return lines.filter(Boolean).join("\n");
	},

	connections,
	rebuild,
};
