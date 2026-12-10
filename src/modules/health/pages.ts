import type { Ctx } from "../../core/context.ts";
import { addDays } from "../../core/time.ts";
import {
	ago,
	chips,
	dot,
	empty,
	type Html,
	hero,
	hours,
	html,
	lineChart,
	num,
	page,
	pill,
	rows,
	section,
	shortDate,
	spark,
	stat,
	stats,
} from "../../ui/kit.ts";
import { bodyModel, labResults } from "./gather.ts";
import { BIOMARKERS, PANEL_TITLES } from "./labs.ts";
import { metricDef } from "./metrics.ts";
import { labTone, type MetricState, type SystemState, toneOf } from "./model.ts";
import { dailyBest, workoutsSince } from "./store.ts";

const tabs = (active: string) =>
	chips([
		{ label: "Overview", href: "/health", active: active === "overview" },
		{ label: "Labs", href: "/health/labs", active: active === "labs" },
		{ label: "Workouts", href: "/health/workouts", active: active === "workouts" },
	]);

export function fmtValue(metric: string, v: number): string {
	const def = metricDef(metric);
	if (def.unit === "h") return hours(v);
	return `${num(v, def.digits)}${def.unit && def.unit !== "steps" ? ` ${def.unit}` : ""}`;
}

const arrow = { up: "↑", down: "↓", flat: "→" } as const;

function metricRow(m: MetricState, today: string) {
	return {
		title: m.label,
		sub:
			m.note ??
			(m.latest
				? `Latest ${fmtValue(m.metric, m.latest.value)}, ${ago(m.latest.day, today)}`
				: "No data"),
		right:
			m.avg7 !== null
				? fmtValue(m.metric, m.avg7)
				: m.latest
					? fmtValue(m.metric, m.latest.value)
					: "",
		rightSub: m.avg7 !== null ? `7-day avg ${m.trend ? arrow[m.trend] : ""}` : "",
		href: `/health/metric/${m.metric}`,
		lead: dot(toneOf(m.status)),
	};
}

function systemPanel(s: SystemState, today: string): Html {
	return html`<div class="panel">
		<div class="finding-head">${dot(toneOf(s.status))}<h3>${s.title}</h3>${pill(s.headline, toneOf(s.status))}</div>
		${s.gap ? html`<p class="prose small" style="margin:8px 0 0 17px">${s.gap}</p>` : ""}
		${s.metrics.length ? html`<div style="margin-top:12px">${rows(s.metrics.map((m) => metricRow(m, today)))}</div>` : ""}
		${
			s.labs?.length
				? html`<div style="margin-top:12px">${rows(
						s.labs
							.filter((l) => l.status !== "normal" && l.status !== "unknown")
							.slice(0, 5)
							.map((l) => ({
								title: l.label,
								sub: `${l.status}, ${shortDate(l.latest.day, today)}`,
								right: `${num(l.latest.value, 2, true)} ${l.latest.unit ?? ""}`,
								href: `/health/metric/lab.${l.name}`,
								lead: dot(toneOf(labTone[l.status])),
							})),
					)}<div style="margin-top:10px"><a class="section-link" href="/health/labs">All ${String(s.labs.length)} results</a></div></div>`
				: ""
		}
	</div>`;
}

export function overviewPage(ctx: Ctx): string {
	const model = bodyModel(ctx);
	const today = ctx.today();
	const sleep = dailyBest(ctx, "sleep.asleep", addDays(today, -29), today);
	const facts = [
		model.age !== null ? `${model.age} years` : null,
		model.weightKg ? `${model.weightKg.toFixed(1)} kg` : null,
		model.bmi ? `BMI ${model.bmi}` : null,
		model.tdeeKcal ? `burns about ${num(model.tdeeKcal)} kcal a day` : null,
	].filter(Boolean);
	const sys = (id: string) => model.systems.find((s) => s.id === id) as SystemState;
	const rhr = sys("heart").metrics[0];
	const steps = sys("activity").metrics.find((m) => m.metric === "activity.steps");
	const body = html`
		${hero("Body", { eyebrow: facts.join(" · ") || "Your body model", lede: model.summary })}
		${tabs("overview")}
		${stats([
			stat(
				"Sleep, 7 days",
				sys("sleep").metrics[0]?.avg7 != null
					? hours(sys("sleep").metrics[0]?.avg7 as number)
					: "None",
				{ tone: toneOf(sys("sleep").status), spark: sleep.slice(-14).map((v) => v.value) },
			),
			stat("Resting HR", rhr?.avg7 != null ? `${Math.round(rhr.avg7)} bpm` : "None", {
				tone: toneOf(sys("heart").status),
			}),
			stat("Steps a day", steps?.avg7 != null ? num(steps.avg7) : "None", {
				tone: toneOf(sys("activity").status),
			}),
			stat("Labs", sys("labs").headline, {
				tone: toneOf(sys("labs").status),
				sub: sys("labs").freshDay ? shortDate(sys("labs").freshDay as string, today) : "",
			}),
		])}
		${sleep.length ? section("Sleep, last 30 nights", html`<div class="panel">${lineChart(sleep, { band: [7, 9], format: hours, tone: toneOf(sys("sleep").status) })}</div>`) : ""}
		${section(
			"Systems",
			model.systems.map((s) => systemPanel(s, today)),
		)}
		<p class="muted small" style="margin-top:18px">Statuses compare your data with published population ranges. They are not a diagnosis.</p>`;
	return page(ctx, { title: "Body", active: "/health", body });
}

export function metricPage(ctx: Ctx, metric: string): string {
	const today = ctx.today();
	const def = metricDef(metric);
	const isLab = metric.startsWith("lab.");
	const values = isLab
		? labResults(ctx)
				.filter((r) => `lab.${r.name}` === metric)
				.map((r) => ({ day: r.day, value: r.value, unit: r.unit, meta: r.meta }))
		: dailyBest(ctx, metric, addDays(today, -365), today).map((v) => ({
				...v,
				unit: def.unit,
				meta: null,
			}));
	const lastLab = isLab ? values.at(-1) : undefined;
	const b = isLab ? BIOMARKERS[metric.slice(4)] : undefined;
	const lo = lastLab?.meta?.refLow ?? b?.low;
	const hi = lastLab?.meta?.refHigh ?? b?.high;
	const range: [number, number] | undefined =
		lo != null || hi != null
			? [lo ?? 0, hi ?? Math.max(...values.map((v) => v.value)) * 1.1]
			: metric === "sleep.asleep"
				? [7, 9]
				: undefined;
	const chartPts = isLab ? values : values.slice(-90);
	const body = html`
		${hero(def.label, { eyebrow: isLab ? "Lab result" : "Body", lede: values.length ? `Latest ${fmtValue(metric, values.at(-1)?.value as number)}${isLab && lastLab?.unit ? ` ${lastLab.unit}` : ""}, ${ago((values.at(-1) as { day: string }).day, today)}` : "No data yet." })}
		${values.length ? html`<div class="panel">${lineChart(chartPts, { ...(range ? { band: range } : {}), format: (v) => (def.unit === "h" ? hours(v) : num(v, def.digits)) })}</div>` : empty("No data yet", "It appears here as soon as a connection or document provides it.", { label: "Connections", href: "/connections" })}
		${range && isLab ? html`<p class="muted small">Shaded: reference range ${lo ?? ""} to ${hi ?? ""}${lastLab?.unit ? ` ${lastLab.unit}` : ""}.</p>` : ""}
		${
			values.length
				? section(
						"Values",
						rows(
							[...values]
								.reverse()
								.slice(0, 60)
								.map((v) => ({
									title: shortDate(v.day, today),
									right: isLab
										? `${num(v.value, 2, true)} ${v.unit ?? ""}`
										: fmtValue(metric, v.value),
									href: isLab && v.meta?.docId ? `/vault/${v.meta.docId}` : undefined,
								})),
						),
					)
				: ""
		}`;
	return page(ctx, {
		title: def.label,
		active: "/health",
		back: isLab ? "/health/labs" : "/health",
		body,
	});
}

export function labsPage(ctx: Ctx): string {
	const today = ctx.today();
	const labs = bodyModel(ctx).systems.find((s) => s.id === "labs")?.labs ?? [];
	const panels = [...new Set(labs.map((l) => l.panel))];
	const body = html`
		${hero("Labs", {
			lede: labs.length
				? `${labs.length} biomarkers, latest from ${shortDate(
						labs
							.map((l) => l.latest.day)
							.sort()
							.at(-1) as string,
						today,
					)}.`
				: "Upload a blood test to start.",
		})}
		${tabs("labs")}
		${
			labs.length
				? panels.map((p) =>
						section(
							PANEL_TITLES[p],
							rows(
								labs
									.filter((l) => l.panel === p)
									.map((l) => ({
										lead: dot(toneOf(labTone[l.status])),
										title: l.label,
										sub: `${l.status === "normal" ? "In range" : l.status}${l.previous ? `, was ${num(l.previous.value, 2, true)} on ${shortDate(l.previous.day, today)}` : ""}`,
										right: `${num(l.latest.value, 2, true)} ${l.latest.unit ?? ""}`,
										rightSub: html`${
											l.history.length > 1
												? spark(
														l.history.map((h) => h.value),
														{ w: 64, h: 18, tone: toneOf(labTone[l.status]) },
													)
												: shortDate(l.latest.day, today)
										}`,
										href: `/health/metric/lab.${l.name}`,
									})),
							),
						),
					)
				: empty(
						"No lab results yet",
						"Drop a blood test PDF or photo anywhere, or into the Second Brain › Inbox folder in iCloud Drive.",
					)
		}`;
	return page(ctx, { title: "Labs", active: "/health", body });
}

export function workoutsPage(ctx: Ctx): string {
	const today = ctx.today();
	const list = workoutsSince(ctx, addDays(today, -180));
	const week = list.filter((w) => w.day >= addDays(today, -6));
	const month = list.filter((w) => w.day >= addDays(today, -29));
	const body = html`
		${hero("Workouts", { lede: `${week.length} this week, ${month.length} in the last 30 days.` })}
		${tabs("workouts")}
		${stats([
			stat("This week", `${Math.round(week.reduce((a, w) => a + w.durationMin, 0))} min`, {
				sub: `${week.length} sessions`,
			}),
			stat("30 days", `${Math.round(month.reduce((a, w) => a + w.durationMin, 0))} min`, {
				sub: `${month.length} sessions`,
			}),
		])}
		${section(
			"Recent",
			list.length
				? rows(
						list.slice(0, 80).map((w) => ({
							title: w.name ?? w.type,
							sub: [
								ago(w.day, today),
								w.distanceKm ? `${num(w.distanceKm, 1)} km` : null,
								w.avgHr ? `${Math.round(w.avgHr)} bpm avg` : null,
							]
								.filter(Boolean)
								.join(" · "),
							right: `${Math.round(w.durationMin)} min`,
							rightSub: w.activeKcal ? `${Math.round(w.activeKcal)} kcal` : "",
						})),
					)
				: empty(
						"No workouts yet",
						"They arrive from Apple Health, Strava, or Garmin through Apple Health.",
						{ label: "Connections", href: "/connections" },
					),
		)}`;
	return page(ctx, { title: "Workouts", active: "/health", body });
}
