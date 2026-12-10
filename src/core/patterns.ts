import { z } from "zod";
import type { Kernel } from "./kernel.ts";
import { errorMessage, log } from "./log.ts";
import type { DailySeries } from "./module.ts";
import { addDays } from "./time.ts";

/**
 * Cross-domain patterns: the payoff of one ontology. Every module offers daily series; this finds
 * pairs from different modules that move together (same day, or one day leading the next), and a
 * model explains only the strongest. Statistics decide what is real; the model only words it.
 */

export interface Series extends DailySeries {
	module: string;
}

export interface Pair {
	a: Series;
	b: Series;
	/** 0: same day. 1: `a` on one day, `b` on the next. */
	lag: 0 | 1;
	r: number;
	n: number;
}

/** Fewer overlapping days than this cannot support a claim. */
export const MIN_DAYS = 21;
/** Weaker correlations are noise at this sample size. */
export const MIN_R = 0.35;

export function pearson(xs: number[], ys: number[]): number {
	const n = xs.length;
	if (n < 3) return 0;
	const mx = xs.reduce((s, v) => s + v, 0) / n;
	const my = ys.reduce((s, v) => s + v, 0) / n;
	let sxy = 0;
	let sxx = 0;
	let syy = 0;
	for (let i = 0; i < n; i++) {
		const dx = (xs[i] as number) - mx;
		const dy = (ys[i] as number) - my;
		sxy += dx * dy;
		sxx += dx * dx;
		syy += dy * dy;
	}
	return sxx === 0 || syy === 0 ? 0 : sxy / Math.sqrt(sxx * syy);
}

/** Pairs across different modules with enough overlap and strength, strongest first. */
export function findPairs(series: Series[], max = 12): Pair[] {
	const out: Pair[] = [];
	for (let i = 0; i < series.length; i++) {
		for (let j = 0; j < series.length; j++) {
			const a = series[i] as Series;
			const b = series[j] as Series;
			if (a.module === b.module) continue;
			for (const lag of [0, 1] as const) {
				// Same-day pairs are symmetric, so each is counted once.
				if (lag === 0 && j <= i) continue;
				const bByDay = new Map(b.points.map((p) => [p.day, p.value]));
				const xs: number[] = [];
				const ys: number[] = [];
				for (const p of a.points) {
					const v = bByDay.get(lag ? addDays(p.day, 1) : p.day);
					if (v === undefined) continue;
					xs.push(p.value);
					ys.push(v);
				}
				if (xs.length < MIN_DAYS) continue;
				const r = pearson(xs, ys);
				if (Math.abs(r) >= MIN_R) out.push({ a, b, lag, r, n: xs.length });
			}
		}
	}
	return out.sort((x, y) => Math.abs(y.r) - Math.abs(x.r)).slice(0, max);
}

const Findings = z.object({
	findings: z
		.array(
			z.object({
				pair: z.number().int().describe("Index of the pair in the list"),
				title: z.string().describe("Plain statement of the pattern, under 80 characters"),
				body: z
					.string()
					.describe(
						"Two or three sentences: the numbers, a plausible reason, and one thing to try",
					),
			}),
		)
		.max(3),
});

/** Monthly: the strongest cross-domain patterns of the last 90 days become at most three findings. */
export async function crossDomainPatterns(k: Kernel): Promise<string> {
	const { ctx } = k;
	const to = ctx.today();
	const from = addDays(to, -90);
	const series: Series[] = [];
	for (const m of k.modules) {
		if (!m.dailySeries) continue;
		try {
			for (const s of m.dailySeries(ctx, from, to)) series.push({ ...s, module: m.id });
		} catch (err) {
			log.error("daily series failed", { module: m.id, error: errorMessage(err) });
		}
	}
	const pairs = findPairs(series.filter((s) => s.points.length >= MIN_DAYS));
	if (pairs.length === 0) return `${series.length} series; no pattern strong enough`;
	const listing = pairs
		.map(
			(p, i) =>
				`${i}. ${p.a.label} (${p.a.unit})${p.lag ? " on a day" : ""} vs ${p.b.label} (${p.b.unit})${p.lag ? " the next day" : " the same day"}: r = ${p.r.toFixed(2)} over ${p.n} days`,
		)
		.join("\n");
	const out = await ctx.llm.json({
		name: "cross-domain-patterns",
		system: `You read correlations between areas of one person's life (health, food, money, mood) and pick the ones worth telling them.
Pick at most three. Skip pairs that are trivially linked (two measures of the same thing) or that offer nothing to act on. Correlation is not cause: say "tends to", never "causes".
Plain, literal sentences with the numbers. No praise, no filler.`,
		prompt: `Last 90 days, to ${to}:\n${listing}`,
		schema: Findings,
	});
	const month = to.slice(0, 7);
	for (const f of out.findings) {
		const p = pairs[f.pair];
		if (!p) continue;
		ctx.insights.raise({
			key: `core.pattern.${month}.${p.a.module}.${p.a.id}.${p.b.module}.${p.b.id}.${p.lag}`,
			module: "patterns",
			level: "digest",
			title: f.title,
			body: f.body,
			evidence: [`r = ${p.r.toFixed(2)} over ${p.n} days, ${from} to ${to}`],
		});
	}
	return `${series.length} series, ${pairs.length} candidate pairs, ${out.findings.length} finding(s)`;
}
