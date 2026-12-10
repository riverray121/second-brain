import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { InsightInput } from "../../core/insights.ts";
import { addDays, daysBetween } from "../../core/time.ts";
import { PANEL_TITLES } from "./labs.ts";
import type { BodyModel, MetricState } from "./model.ts";

/**
 * Health findings. Rules run daily on the body model; each key names the finding and its month,
 * so a condition that persists produces one finding a month at most, and one that clears resolves.
 */

const RULE_PREFIX = "health.rule.";

function metric(model: BodyModel, system: string, name: string): MetricState | undefined {
	return model.systems
		.find((s) => s.id === system)
		?.metrics.find((m) => m.metric === name || m.metric.startsWith(name));
}

/** Pure: the findings the model supports today. */
export function ruleFindings(model: BodyModel): InsightInput[] {
	const month = model.asOf.slice(0, 7);
	const out: InsightInput[] = [];
	const add = (
		id: string,
		level: InsightInput["level"],
		title: string,
		body: string,
		evidence: string[] = [],
		href = "/health",
	) =>
		out.push({
			key: `${RULE_PREFIX}${id}`,
			module: "health",
			level,
			title,
			body,
			evidence,
			suggestions: [{ label: "Open Body", href }],
		});

	const sleep = metric(model, "sleep", "sleep.asleep");
	if (
		sleep?.avg7 != null &&
		sleep.status !== "good" &&
		model.systems.find((s) => s.id === "sleep")?.status !== "unknown"
	) {
		const h = Math.floor(sleep.avg7);
		const m = Math.round((sleep.avg7 - h) * 60);
		add(
			`sleep-short.${month}`,
			"digest",
			"Sleep is running short",
			`You averaged ${h}h ${m}m a night over the last 7 days. Adults need 7 or more; the cheapest fix is a fixed wake time and a bedtime alarm.`,
			[`7-day average ${sleep.avg7.toFixed(1)} h, 30-day ${sleep.avg30?.toFixed(1) ?? "?"} h`],
			"/health/metric/sleep.asleep",
		);
	}
	const rhr = metric(model, "heart", "hr.");
	if (rhr?.note?.includes("baseline")) {
		add(
			`rhr-up.${month}`,
			"digest",
			"Resting heart rate is up",
			`Resting heart rate is ${rhr.note}. Common causes: illness coming on, poor sleep, alcohol, heat, or hard training without recovery.`,
			[],
			`/health/metric/${rhr.metric}`,
		);
	}
	const hrv = metric(model, "heart", "hrv.");
	if (hrv?.note) {
		add(
			`hrv-down.${month}`,
			"digest",
			"Recovery is down",
			`HRV is ${hrv.note}. Lighter training and an earlier night usually bring it back within days.`,
			[],
			`/health/metric/${hrv.metric}`,
		);
	}
	const steps = metric(model, "activity", "activity.steps");
	if (steps?.status === "alert" && steps.avg7 != null) {
		add(
			`low-activity.${month}`,
			"digest",
			"Very little movement this week",
			`About ${Math.round(steps.avg7).toLocaleString("en-US")} steps a day. Health benefits rise steeply up to about 7,000; a 20-minute walk adds about 2,500.`,
			[],
			"/health/metric/activity.steps",
		);
	}
	const weight = metric(model, "body", "body.weight");
	if (weight?.avg7 != null && weight.avg30 != null && weight.latest) {
		const change = weight.avg7 - weight.avg30;
		if (Math.abs(change) / weight.avg30 > 0.02 && daysBetween(weight.latest.day, model.asOf) <= 7) {
			add(
				`weight-change.${month}`,
				"info",
				`Weight is ${change > 0 ? "up" : "down"} ${Math.abs(change).toFixed(1)} kg`,
				`Your 7-day average weight is ${weight.avg7.toFixed(1)} kg against ${weight.avg30.toFixed(1)} kg over 30 days.`,
				[],
				"/health/metric/body.weight",
			);
		}
	}
	const labs = model.systems.find((s) => s.id === "labs");
	for (const l of labs?.labs ?? []) {
		if (l.status === "critical") {
			add(
				`lab-critical.${l.name}.${l.latest.day}`,
				"urgent",
				`${l.label} is at a critical level`,
				`${l.label} was ${l.latest.value} ${l.latest.unit ?? ""} on ${l.latest.day}. Values like this need a doctor promptly; call your clinic or the lab today.`,
				[],
				"/health/labs",
			);
		} else if (l.status === "high" || l.status === "low") {
			const lo = l.latest.meta?.refLow;
			const hi = l.latest.meta?.refHigh;
			const range =
				lo != null && hi != null
					? ` (range ${lo} to ${hi})`
					: hi != null
						? ` (range under ${hi})`
						: lo != null
							? ` (range over ${lo})`
							: "";
			add(
				`lab.${l.name}.${l.latest.day}`,
				"digest",
				`${l.label} is ${l.status}`,
				`${l.label} was ${l.latest.value} ${l.latest.unit ?? ""}${range} on ${l.latest.day}${l.previous ? `, ${l.previous.value} on ${l.previous.day}` : ""}. Worth raising at your next doctor visit.`,
				[PANEL_TITLES[l.panel]],
				"/health/labs",
			);
		}
	}
	if (labs && (labs.labs?.length ?? 0) === 0) {
		add(
			`labs-none.${model.asOf.slice(0, 4)}`,
			"info",
			"No blood test on file",
			"Upload your most recent blood test so the body model can include it. If you have none from the last year, a yearly panel is worth booking.",
			[],
			"/vault",
		);
	} else if (labs?.freshDay && daysBetween(labs.freshDay, model.asOf) > 365) {
		add(
			`labs-stale.${model.asOf.slice(0, 4)}`,
			"info",
			"Blood test is over a year old",
			`Your latest results are from ${labs.freshDay}. A yearly panel catches slow changes early.`,
			[],
			"/health/labs",
		);
	}
	return out;
}

/** Raises today's rule findings, resolves the ones whose condition cleared, and escalates follow-ups that are near. */
export function applyRules(ctx: Ctx, model: BodyModel): number {
	const found = ruleFindings(model);
	for (const f of found) ctx.insights.raise(f);
	ctx.insights.resolveMissing(RULE_PREFIX, new Set(found.map((f) => f.key)));
	const today = ctx.today();
	for (const i of ctx.insights.list({ module: "health" })) {
		if (!i.key.startsWith("health.followup.")) continue;
		const due = /Follow-up due (\d{4}-\d{2}-\d{2})/.exec(i.title)?.[1];
		if (due && i.level !== "urgent" && due >= today && due <= addDays(today, 3)) {
			ctx.insights.raise({ ...i, level: "urgent" });
		}
	}
	return found.length;
}

const Review = z.object({
	findings: z
		.array(
			z.object({
				slug: z.string().describe("short-kebab-name for this area"),
				title: z.string(),
				body: z
					.string()
					.describe(
						"Two or three plain sentences: what the data shows, why it matters, one concrete next step",
					),
				evidence: z.array(z.string()).describe("The numbers and dates behind it"),
			}),
		)
		.max(3),
});

/** Monthly: a careful read of the whole model for the areas most worth addressing. */
export async function monthlyReview(ctx: Ctx, model: BodyModel): Promise<string> {
	const out = await ctx.llm.json({
		name: "health-review",
		system: `You review one person's body model, the way a careful preventive-medicine physician would read a chart before an annual check-up.
Pick at most three areas most worth addressing now, ranked by expected health impact. Use only the data given; cite numbers and dates.
Do not diagnose. Do not repeat what is fine. If nothing is worth raising, return no findings. If an important area has no data, a finding may be to measure it.`,
		prompt: JSON.stringify(model),
		schema: Review,
	});
	const month = model.asOf.slice(0, 7);
	for (const f of out.findings) {
		ctx.insights.raise({
			key: `health.review.${month}.${f.slug}`,
			module: "health",
			level: "digest",
			title: f.title,
			body: f.body,
			evidence: f.evidence,
			suggestions: [{ label: "Open Body", href: "/health" }],
		});
	}
	return `health review: ${out.findings.length} finding(s)`;
}
