import type { Ctx } from "../../core/context.ts";
import type { DailySeries } from "../../core/module.ts";
import { entries } from "./store.ts";

/** Mood and energy, averaged per day, for cross-domain patterns. */
export function journalSeries(ctx: Ctx, from: string, to: string): DailySeries[] {
	const byDay = new Map<string, { mood: number[]; energy: number[] }>();
	for (const e of entries(ctx, from, to)) {
		const d = byDay.get(e.props.day) ?? { mood: [], energy: [] };
		if (e.props.mood !== null) d.mood.push(e.props.mood);
		if (e.props.energy !== null) d.energy.push(e.props.energy);
		byDay.set(e.props.day, d);
	}
	const avg = (key: "mood" | "energy") =>
		[...byDay.entries()]
			.filter(([, d]) => d[key].length > 0)
			.map(([day, d]) => ({ day, value: d[key].reduce((s, v) => s + v, 0) / d[key].length }));
	return [
		{ id: "mood", label: "Mood", unit: "1 to 5", points: avg("mood") },
		{ id: "energy", label: "Energy", unit: "1 to 5", points: avg("energy") },
	];
}
