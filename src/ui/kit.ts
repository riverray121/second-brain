import type { Ctx } from "../core/context.ts";
import type { HomeCard, Tone } from "../core/module.ts";
import { daysBetween } from "../core/time.ts";
import { type Html, html, raw } from "./html.ts";
import { icon } from "./icons.ts";

/**
 * The UI kit every page is built from. One look everywhere: calm paper surfaces, serif numbers,
 * a single accent, and color only where it carries meaning (good, watch, alert).
 */

export type { Html } from "./html.ts";
export { html, markdown, raw } from "./html.ts";
export { icon } from "./icons.ts";

// ---------- formatting ----------

export function money(
	amount: number,
	currency = "USD",
	opts: { cents?: boolean; sign?: boolean } = {},
): string {
	const s = new Intl.NumberFormat("en-US", {
		style: "currency",
		currency,
		maximumFractionDigits: opts.cents ? 2 : 0,
		minimumFractionDigits: opts.cents ? 2 : 0,
	}).format(Math.abs(amount));
	if (amount < 0) return `−${s}`;
	return opts.sign && amount > 0 ? `+${s}` : s;
}

/** A number with `digits` decimals; with `trim`, up to `digits` (a lab value prints as 48, 5.4, 2.15). */
export function num(n: number, digits = 0, trim = false): string {
	return new Intl.NumberFormat("en-US", {
		maximumFractionDigits: digits,
		minimumFractionDigits: trim ? 0 : digits,
	}).format(n);
}

/** 7.2 hours -> "7h 12m". */
export function hours(h: number): string {
	const total = Math.round(h * 60);
	return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, "0")}m`;
}

/** A date relative to today: "today", "yesterday", "3 days ago", or "Mar 4". */
export function ago(day: string, today: string): string {
	const d = daysBetween(day.slice(0, 10), today);
	if (d === 0) return "today";
	if (d === 1) return "yesterday";
	if (d > 1 && d < 14) return `${d} days ago`;
	if (d === -1) return "tomorrow";
	if (d < -1 && d > -14) return `in ${-d} days`;
	return shortDate(day, today);
}

export function shortDate(day: string, today?: string): string {
	const d = new Date(`${day.slice(0, 10)}T12:00:00Z`);
	const sameYear = !today || day.slice(0, 4) === today.slice(0, 4);
	return d.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		...(sameYear ? {} : { year: "numeric" }),
		timeZone: "UTC",
	});
}

// ---------- charts ----------

/** A small trend line, no axes. */
export function spark(values: number[], opts: { w?: number; h?: number; tone?: Tone } = {}): Html {
	const w = opts.w ?? 120;
	const h = opts.h ?? 32;
	const v = values.filter((x) => Number.isFinite(x));
	// Fewer than two points, or a series of only zeros, says nothing a line could show.
	if (v.length < 2 || v.every((x) => x === 0)) return html``;
	const min = Math.min(...v);
	const max = Math.max(...v);
	const span = max - min || 1;
	const pts = v.map(
		(y, i) => [(i / (v.length - 1)) * (w - 4) + 2, h - 3 - ((y - min) / span) * (h - 6)] as const,
	);
	const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
	const last = pts.at(-1) ?? [0, 0];
	const id = `g${Math.random().toString(36).slice(2, 8)}`;
	return raw(
		`<svg class="spark tone-${opts.tone ?? "neutral"}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".18"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs><polygon points="2,${h} ${line} ${w - 2},${h}" fill="url(#${id})"/><polyline points="${line}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.5" fill="currentColor"/></svg>`,
	);
}

/**
 * A full-width line chart for detail pages: values over days, an optional reference band (a
 * normal range or a goal), and labels for the first, last, min and max only.
 */
export function lineChart(
	points: { day: string; value: number }[],
	opts: {
		band?: [number, number];
		unit?: string;
		tone?: Tone;
		height?: number;
		format?: (n: number) => string;
	} = {},
): Html {
	if (points.length === 0) return html`<div class="chart-empty">No data yet</div>`;
	const W = 640;
	const H = opts.height ?? 180;
	const pad = { l: 8, r: 8, t: 16, b: 22 };
	const fmt = opts.format ?? ((n: number) => num(n, Math.abs(n) < 10 ? 1 : 0));
	const ys = points.map((p) => p.value);
	let min = Math.min(...ys, ...(opts.band ?? []));
	let max = Math.max(...ys, ...(opts.band ?? []));
	if (min === max) {
		min -= 1;
		max += 1;
	}
	const span = max - min;
	min -= span * 0.08;
	max += span * 0.08;
	const t0 = new Date(points[0]?.day ?? "").getTime();
	const t1 = new Date(points.at(-1)?.day ?? "").getTime();
	const x = (day: string) =>
		t1 === t0 ? W / 2 : pad.l + ((new Date(day).getTime() - t0) / (t1 - t0)) * (W - pad.l - pad.r);
	const y = (v: number) => pad.t + (1 - (v - min) / (max - min)) * (H - pad.t - pad.b);
	const line = points.map((p) => `${x(p.day).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
	const band = opts.band
		? `<rect x="0" width="${W}" y="${y(opts.band[1]).toFixed(1)}" height="${Math.max(0, y(opts.band[0]) - y(opts.band[1])).toFixed(1)}" class="band"/>`
		: "";
	const dots =
		points.length <= 40
			? points
					.map(
						(p) =>
							`<circle cx="${x(p.day).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="2.6"><title>${p.day}: ${fmt(p.value)}${opts.unit ?? ""}</title></circle>`,
					)
					.join("")
			: "";
	const last = points.at(-1) as { day: string; value: number };
	const first = points[0] as { day: string; value: number };
	return raw(
		`<figure class="chart tone-${opts.tone ?? "accent"}"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img">${band}<polyline points="${line}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>${dots}</svg><figcaption><span>${shortDate(first.day)}</span><span class="chart-last">${fmt(last.value)}${opts.unit ?? ""} · ${shortDate(last.day)}</span></figcaption></figure>`,
	);
}

/** Horizontal bars, e.g. spending by category. `ref` draws a tick, such as a budget or average. */
export function bars(
	items: {
		label: string;
		value: number;
		display: string;
		ref?: number;
		tone?: Tone;
		href?: string;
		sub?: string;
	}[],
): Html {
	const max = Math.max(1, ...items.map((i) => Math.max(i.value, i.ref ?? 0)));
	return html`<div class="bars">${items.map(
		(i) => html`<a class="bar-row" ${i.href ? raw(`href="${i.href}"`) : ""}>
			<div class="bar-top"><span class="bar-label">${i.label}</span><span class="bar-value num">${i.display}</span></div>
			<div class="bar-track"><div class="bar-fill tone-${i.tone ?? "accent"}" style="width:${((i.value / max) * 100).toFixed(1)}%"></div>${
				i.ref
					? raw(`<div class="bar-ref" style="left:${((i.ref / max) * 100).toFixed(1)}%"></div>`)
					: ""
			}</div>
			${i.sub ? html`<div class="bar-sub">${i.sub}</div>` : ""}
		</a>`,
	)}</div>`;
}

/** A progress ring, 0 to 1. */
export function ring(fraction: number, label: string, tone: Tone = "accent"): Html {
	const r = 26;
	const c = 2 * Math.PI * r;
	const f = Math.max(0, Math.min(1, fraction));
	return raw(
		`<div class="ring tone-${tone}"><svg width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="${r}" class="ring-track"/><circle cx="32" cy="32" r="${r}" class="ring-fill" stroke-dasharray="${(f * c).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 32 32)"/></svg><span>${label}</span></div>`,
	);
}

// ---------- blocks ----------

export function dot(tone: Tone): Html {
	return raw(`<span class="dot tone-${tone}"></span>`);
}

export function pill(text: string, tone: Tone = "neutral"): Html {
	return html`<span class="pill tone-${tone}">${text}</span>`;
}

export function section(
	title: string,
	body: Html | Html[],
	opts: { href?: string; link?: string; id?: string } = {},
): Html {
	return html`<section class="section" ${opts.id ? raw(`id="${opts.id}"`) : ""}>
		<header class="section-head"><h2>${title}</h2>${opts.href ? html`<a class="section-link" href="${opts.href}">${opts.link ?? "All"} ${raw(icon("arrow", 14))}</a>` : ""}</header>
		${body}
	</section>`;
}

export function stat(
	label: string,
	value: string,
	opts: { sub?: string; tone?: Tone; spark?: number[] } = {},
): Html {
	return html`<div class="stat">
		<div class="stat-label">${opts.tone ? dot(opts.tone) : ""}${label}</div>
		<div class="stat-value num">${value}</div>
		${opts.sub ? html`<div class="stat-sub">${opts.sub}</div>` : ""}
		${opts.spark ? spark(opts.spark, { tone: opts.tone ?? "neutral", w: 140, h: 28 }) : ""}
	</div>`;
}

export function stats(items: Html[]): Html {
	return html`<div class="stats">${items}</div>`;
}

export function homeCard(c: HomeCard): Html {
	return html`<a class="card home-card" href="${c.href}">
		<div class="card-title">${dot(c.tone ?? "neutral")}${c.title}</div>
		<div class="card-headline num">${c.headline}</div>
		${c.detail ? html`<div class="card-detail">${c.detail}</div>` : ""}
		${c.spark ? html`<div class="card-spark">${spark(c.spark, { tone: c.tone ?? "neutral", w: 132, h: 30 })}</div>` : ""}
	</a>`;
}

export interface Row {
	title: string | Html;
	sub?: string | Html;
	right?: string | Html;
	rightSub?: string | Html;
	href?: string;
	lead?: Html;
}

export function rows(items: Row[]): Html {
	return html`<div class="rows">${items.map((r) => {
		const inner = html`${r.lead ? html`<div class="row-lead">${r.lead}</div>` : ""}<div class="row-main"><div class="row-title">${r.title}</div>${r.sub ? html`<div class="row-sub">${r.sub}</div>` : ""}</div>${
			r.right !== undefined
				? html`<div class="row-right"><div class="num">${r.right}</div>${r.rightSub ? html`<div class="row-sub">${r.rightSub}</div>` : ""}</div>`
				: ""
		}`;
		return r.href
			? html`<a class="row" href="${r.href}">${inner}</a>`
			: html`<div class="row">${inner}</div>`;
	})}</div>`;
}

export function empty(
	title: string,
	body?: string | Html,
	action?: { label: string; href: string },
): Html {
	return html`<div class="empty"><div class="empty-title">${title}</div>${body ? html`<div class="empty-body">${body}</div>` : ""}${
		action ? html`<a class="button" href="${action.href}">${action.label}</a>` : ""
	}</div>`;
}

export function chips(items: { label: string; href: string; active?: boolean }[]): Html {
	return html`<nav class="chips">${items.map((c) => html`<a class="chip ${c.active ? "active" : ""}" href="${c.href}">${c.label}</a>`)}</nav>`;
}

/** The page title block: a small eyebrow, a serif title, and an optional one-line lede. */
export function hero(title: string, opts: { eyebrow?: string; lede?: string | Html } = {}): Html {
	return html`<header class="hero">${opts.eyebrow ? html`<div class="eyebrow">${opts.eyebrow}</div>` : ""}<h1>${title}</h1>${opts.lede ? html`<p class="lede">${opts.lede}</p>` : ""}</header>`;
}

// ---------- page ----------

interface NavItem {
	href: string;
	label: string;
	icon: string;
}

/** Tab bar: Today, the three modules with the lowest `nav` order, and More. */
function nav(ctx: Ctx): { tabs: NavItem[]; more: NavItem[] } {
	const modules = ctx
		.modules()
		.filter((m) => m.nav !== undefined && m.routes)
		.sort((a, b) => (a.nav ?? 0) - (b.nav ?? 0))
		.map((m) => ({ href: `/${m.id}`, label: m.title, icon: m.icon }));
	return {
		tabs: [
			{ href: "/", label: "Today", icon: "today" },
			...modules.slice(0, 3),
			{ href: "/more", label: "More", icon: "more" },
		],
		more: [
			...modules.slice(3),
			{ href: "/vault", label: "Documents", icon: "vault" },
			{ href: "/insights", label: "Findings", icon: "insights" },
			{ href: "/actions", label: "Actions", icon: "actions" },
			{ href: "/me", label: "About me", icon: "me" },
			{ href: "/connections", label: "Connections", icon: "plug" },
			{ href: "/system", label: "System", icon: "system" },
		],
	};
}

export function moreItems(ctx: Ctx): NavItem[] {
	return nav(ctx).more;
}

export function page(
	ctx: Ctx,
	opts: { title: string; active: string; body: Html | Html[]; back?: string },
): string {
	const { tabs, more } = nav(ctx);
	const isActive = (href: string) =>
		href === "/" ? opts.active === "/" : opts.active.startsWith(href);
	const moreActive = more.some((m) => isActive(m.href)) || opts.active === "/more";
	return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f6f4ef" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#121211" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Brain">
<link rel="manifest" href="/static/manifest.webmanifest">
<link rel="apple-touch-icon" href="/static/icon-180.png">
<link rel="icon" href="/static/icon.svg">
<link rel="stylesheet" href="/static/app.css">
<title>${opts.title} · Second Brain</title>
</head>
<body>
<div class="shell">
	<aside class="sidebar">
		<a class="brand" href="/">${raw(brandMark())}<span>Second Brain</span></a>
		<nav class="side-nav">
			${[...tabs.filter((t) => t.href !== "/more"), ...more].map(
				(t) =>
					html`<a href="${t.href}" class="${isActive(t.href) ? "active" : ""}">${raw(icon(t.icon, 18))}<span>${t.label}</span></a>`,
			)}
		</nav>
	</aside>
	<main class="main">
		${opts.back ? html`<a class="back" href="${opts.back}">${raw(icon("back", 16))} Back</a>` : ""}
		${opts.body}
	</main>
</div>
<nav class="tabbar">
	${tabs.map(
		(t) =>
			html`<a href="${t.href}" class="${(t.href === "/more" ? moreActive : isActive(t.href)) ? "active" : ""}">${raw(icon(t.icon, 22))}<span>${t.label}</span></a>`,
	)}
</nav>
<div class="drop-veil"><div>Drop to file it</div></div>
<script src="/static/app.js" defer></script>
</body>
</html>`.value;
}

function brandMark(): string {
	return `<svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="var(--accent)"/><path d="M10 19.5c0-4 2.7-7.5 6-7.5s6 3.5 6 7.5" fill="none" stroke="var(--bg)" stroke-width="2.4" stroke-linecap="round"/><circle cx="16" cy="12" r="2.2" fill="var(--bg)"/></svg>`;
}

export function toneFor(value: number, good: [number, number], watch: [number, number]): Tone {
	if (value >= good[0] && value <= good[1]) return "good";
	if (value >= watch[0] && value <= watch[1]) return "watch";
	return "alert";
}
