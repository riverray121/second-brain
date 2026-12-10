import type { Hono } from "hono";
import type { Ctx } from "../../core/context.ts";
import { addDays } from "../../core/time.ts";
import {
	chips,
	empty,
	hero,
	html,
	lineChart,
	page,
	pill,
	raw,
	ring,
	rows,
	section,
	shortDate,
	stat,
	stats,
} from "../../ui/kit.ts";
import { NUTRIENTS, type Totals } from "./nutrition.ts";
import { currentTargets, dailyTotals, mealsOn } from "./store.ts";

const r = (v: number | undefined) => Math.round(v ?? 0);

function dayPage(ctx: Ctx, day: string): string {
	const today = ctx.today();
	const t = currentTargets(ctx, today);
	const totals: Totals = dailyTotals(ctx, day, day).get(day) ?? {};
	const meals = mealsOn(ctx, day);
	const from = addDays(day, -13);
	const range = dailyTotals(ctx, from, day);
	const series = (k: keyof Totals) =>
		[...range.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([d, v]) => ({ day: d, value: v[k] ?? 0 }));
	const frac = (v: number | undefined, target: number | null) => (target ? (v ?? 0) / target : 0);
	const fiberTone = (totals.fiber_g ?? 0) >= t.fiber_g[0] ? "good" : "watch";
	const isToday = day === today;

	const rings = html`<div class="panel" style="display:flex;justify-content:space-around;gap:12px;text-align:center">
		<div>${ring(frac(totals.kcal, t.kcal), t.kcal ? `${Math.round(frac(totals.kcal, t.kcal) * 100)}%` : "–", "accent")}<div class="stat-label" style="justify-content:center;margin-top:6px">${r(totals.kcal).toLocaleString("en-US")} kcal</div><div class="stat-sub">${t.kcal ? `of ${t.kcal.toLocaleString("en-US")}` : "set profile"}</div></div>
		<div>${ring(frac(totals.protein_g, t.protein_g), `${r(totals.protein_g)}g`, (totals.protein_g ?? 0) >= (t.protein_g ?? Number.POSITIVE_INFINITY) ? "good" : "accent")}<div class="stat-label" style="justify-content:center;margin-top:6px">Protein</div><div class="stat-sub">${t.protein_g ? `of ${t.protein_g} g` : "add weight"}</div></div>
		<div>${ring(frac(totals.fiber_g, t.fiber_g[0]), `${r(totals.fiber_g)}g`, fiberTone)}<div class="stat-label" style="justify-content:center;margin-top:6px">Fiber</div><div class="stat-sub">${t.fiber_g[0]} to ${t.fiber_g[1]} g</div></div>
	</div>`;

	const details = stats([
		stat("Carbs", `${r(totals.carbs_g)} g`, { sub: `${r(totals.sugar_g)} g sugar` }),
		stat("Fat", `${r(totals.fat_g)} g`, { sub: `${r(totals.satfat_g)} g saturated` }),
		stat("Sodium", `${r(totals.sodium_mg).toLocaleString("en-US")} mg`, {
			sub: `limit ${t.sodium_mg.toLocaleString("en-US")}`,
			tone: (totals.sodium_mg ?? 0) > t.sodium_mg ? "watch" : "good",
		}),
		stat("Meals", String(meals.length), {
			sub: meals.length ? meals.map((m) => m.props.mealType).join(", ") : "none",
		}),
	]);

	const micros = NUTRIENTS.filter(
		(n) =>
			n.key.match(/^(iron|calcium|potassium|vitc|vitd|b12|omega3)/) && totals[n.key] !== undefined,
	);

	const mealRows = meals.length
		? rows(
				meals.map((m) => ({
					lead: m.props.docId
						? raw(
								`<img src="/file/${m.props.docId}" alt="" style="width:48px;height:48px;object-fit:cover;border-radius:12px;display:block" loading="lazy">`,
							)
						: raw(
								`<span style="display:grid;place-items:center;width:48px;height:48px;border-radius:12px;background:var(--surface-2)">${m.props.mealType[0]?.toUpperCase()}</span>`,
							),
					title: m.props.description,
					sub: html`${new Date(m.props.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: ctx.cfg.owner.timezone })} · ${m.props.mealType} · ${m.props.items.map((i) => i.name).join(", ")}`,
					right: `${r(m.props.totals.kcal)} kcal`,
					rightSub: html`${r(m.props.totals.protein_g)} g protein ${m.props.confidence === "low" ? pill("rough", "watch") : ""}`,
					...(m.props.docId ? { href: `/vault/${m.props.docId}` } : {}),
				})),
			)
		: empty(
				isToday ? "Nothing logged yet today" : "Nothing logged this day",
				"Send a photo of what you eat, or type it on the Today page: “beef noodle soup, large”. I estimate the rest.",
				{ label: "Log a meal", href: "/" },
			);

	const body = html`
		${hero(isToday ? "Food today" : shortDate(day, today), {
			eyebrow: "Food",
			lede: t.missing.length
				? html`Targets need your ${t.missing.join(", ")}. <a href="/me" style="color:var(--accent)">Set your profile</a>.`
				: t.basis
					? `Daily target ${t.kcal?.toLocaleString("en-US")} kcal: ${t.basis}.`
					: "",
		})}
		${chips([
			{ label: "‹ Previous", href: `/food/${addDays(day, -1)}` },
			{ label: "Today", href: "/food", active: isToday },
			...(isToday ? [] : [{ label: "Next ›", href: `/food/${addDays(day, 1)}` }]),
		])}
		${rings}
		${section("Meals", mealRows)}
		${section("Breakdown", details)}
		${
			micros.length
				? section(
						"Micronutrients (estimated)",
						rows(micros.map((n) => ({ title: n.label, right: `${totals[n.key]} ${n.unit}` }))),
					)
				: ""
		}
		${section(
			"Last 14 days",
			html`<div class="panel"><div class="stat-label" style="margin-bottom:8px">Calories</div>${lineChart(series("kcal"), { unit: " kcal", ...(t.kcal ? { band: [t.kcal * 0.9, t.kcal * 1.1] as [number, number] } : {}) })}</div>
			<div class="panel"><div class="stat-label" style="margin-bottom:8px">Protein</div>${lineChart(series("protein_g"), { unit: " g", tone: "good", ...(t.protein_g ? { band: [t.protein_g, t.protein_g * 1.4] as [number, number] } : {}) })}</div>`,
		)}
		<p class="muted small" style="margin-top:18px">Photo estimates are approximate. Correct any meal by telling me, e.g. “that ramen was a small bowl”.</p>`;
	return page(ctx, { title: "Food", active: "/food", body });
}

export function foodRoutes(app: Hono, ctx: Ctx): void {
	app.get("/", (c) => c.html(dayPage(ctx, ctx.today())));
	app.get("/:day{\\d{4}-\\d{2}-\\d{2}}", (c) => c.html(dayPage(ctx, c.req.param("day"))));
}
