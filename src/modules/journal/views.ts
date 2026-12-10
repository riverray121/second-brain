import type { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { Tone } from "../../core/module.ts";
import { addDays } from "../../core/time.ts";
import {
	ago,
	chips,
	dot,
	empty,
	hero,
	html,
	icon,
	markdown,
	page,
	pill,
	raw,
	section,
	shortDate,
	spark,
} from "../../ui/kit.ts";
import { type Entry, entries, type Loop, type LoopVerb, openLoops } from "./store.ts";

const moodTone = (m: number | null): Tone =>
	m === null ? "neutral" : m >= 4 ? "good" : m === 3 ? "accent" : m === 2 ? "watch" : "alert";
const kindLabel = { worry: "Worry", todo: "To do", idea: "Idea", waiting: "Waiting on" } as const;

function loopCard(l: Loop, today: string) {
	const due = l.props.nextCheck && l.props.nextCheck <= today;
	const verb = (v: LoopVerb, label: string, done: string, primary = false) =>
		html`<button class="button ${primary ? "primary" : v === "park" ? "" : "quiet"}" data-post="/journal/api/loops/${l.id}/${v}" data-done="${done}">${v === "done" ? raw(icon("check", 16)) : ""}${label}</button>`;
	return html`<article class="finding" data-remove-on-done>
		<div class="finding-head">${dot(due ? "watch" : "neutral")}<h3>${l.props.text}</h3>${pill(kindLabel[l.props.kind], "neutral")}</div>
		${l.props.action ? html`<p>Next step: ${l.props.action}</p>` : ""}
		${l.props.status === "parked" && l.props.reason ? html`<p>Let it go: ${l.props.reason}</p>` : ""}
		<div class="finding-actions">
			${l.props.status === "open" ? [verb("done", "Done", "Closed", true), verb("park", "Park", "Parked"), verb("snooze", "Next week", "Snoozed a week")] : verb("reopen", "Reopen", "Reopened")}
		</div>
		<div class="finding-meta">${l.props.nextCheck ? `look again ${ago(l.props.nextCheck, today)} · ` : ""}from ${shortDate(l.props.createdDay, today)}</div>
	</article>`;
}

function entryView(e: Entry, ctx: Ctx) {
	const time = new Date(e.props.at).toLocaleTimeString("en-US", {
		hour: "numeric",
		minute: "2-digit",
		timeZone: ctx.cfg.owner.timezone,
	});
	return html`<div class="row" style="align-items:flex-start">
		<div class="row-lead" style="padding-top:7px">${dot(moodTone(e.props.mood))}</div>
		<div class="row-main">
			<div class="row-sub">${time}${e.props.mood !== null ? ` · mood ${e.props.mood}/5` : ""}${e.props.enriched ? "" : " · reading"}</div>
			<div class="prose" style="color:var(--ink)">${markdown(e.props.text)}</div>
			${e.props.themes.length ? html`<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px">${e.props.themes.map((t) => pill(t, "neutral"))}</div>` : ""}
		</div>
	</div>`;
}

function journalPage(ctx: Ctx): string {
	const today = ctx.today();
	const open = openLoops(ctx);
	const list = entries(ctx, addDays(today, -30), today);
	const mood = ctx.onto.daily("mind.mood", "avg", addDays(today, -29), today);
	const byDay = new Map<string, Entry[]>();
	for (const e of list) byDay.set(e.props.day, [...(byDay.get(e.props.day) ?? []), e]);
	const body = html`
		${hero("Journal", { lede: "Write what is on your mind. I keep it, pull out anything that needs doing, and tell you what you can let go." })}
		<form class="capture" data-json="/journal/api/write" data-done="Kept. Reading it now." data-reload autocomplete="off">
			<textarea name="text" rows="3" placeholder="How are you, really?" required></textarea>
			<div class="capture-bar"><span class="grow"></span><button class="send" type="submit" aria-label="Save">${raw(icon("send", 18))}</button></div>
		</form>
		${
			mood.length > 1
				? section(
						"Mood, 30 days",
						html`<div class="panel">${spark(
							mood.map((d) => d.value),
							{ w: 640, h: 56, tone: "accent" },
						)}</div>`,
					)
				: ""
		}
		${
			open.length
				? section(
						"Open loops",
						open.slice(0, 6).map((l) => loopCard(l, today)),
						{ href: "/journal/loops", link: `All ${open.length}` },
					)
				: ""
		}
		${section(
			"Entries",
			byDay.size
				? [...byDay.entries()].map(
						([day, es]) =>
							html`<div class="section-head" style="margin:18px 0 8px"><h2>${ago(day, today)}</h2></div><div class="rows">${[...es].reverse().map((e) => entryView(e, ctx))}</div>`,
					)
				: empty(
						"No entries yet",
						"Write one line above. Worries, plans, how the day went: anything you want out of your head.",
					),
		)}`;
	return page(ctx, { title: "Journal", active: "/journal", body });
}

function loopsPage(ctx: Ctx, status: string): string {
	const today = ctx.today();
	const list =
		status === "open"
			? openLoops(ctx)
			: ctx.onto.list<Loop["props"]>("loop", { where: { "$.status": status }, limit: 100 });
	const body = html`
		${hero("Open loops", { lede: "Everything you mentioned that might need something. Close it, park it, or let it come back later." })}
		${chips([
			{ label: "Open", href: "/journal/loops", active: status === "open" },
			{ label: "Parked", href: "/journal/loops?status=parked", active: status === "parked" },
			{ label: "Done", href: "/journal/loops?status=done", active: status === "done" },
		])}
		${list.length ? list.map((l) => loopCard(l, today)) : empty(status === "open" ? "Nothing open" : `Nothing ${status}`, status === "open" ? "Your head is clear." : undefined)}`;
	return page(ctx, { title: "Open loops", active: "/journal", back: "/journal", body });
}

export function journalRoutes(
	app: Hono,
	ctx: Ctx,
	api: { write: (text: string) => Entry; loopVerb: (id: string, verb: LoopVerb) => Loop },
): void {
	app.get("/", (c) => c.html(journalPage(ctx)));
	app.get("/loops", (c) => {
		const s = c.req.query("status");
		return c.html(loopsPage(ctx, s === "parked" || s === "done" ? s : "open"));
	});
	app.post("/api/write", async (c) => {
		const { text } = z.object({ text: z.string().trim().min(1) }).parse(await c.req.json());
		const e = api.write(text);
		return c.json({ id: e.id });
	});
	app.post("/api/loops/:id/:verb{done|park|reopen|snooze}", (c) => {
		const l = api.loopVerb(c.req.param("id"), c.req.param("verb") as LoopVerb);
		return c.json({ id: l.id, ...l.props });
	});
}
