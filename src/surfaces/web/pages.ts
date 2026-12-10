import type { Kernel } from "../../core/kernel.ts";
import { errorMessage } from "../../core/log.ts";
import { getMe } from "../../core/me.ts";
import type { HomeCard } from "../../core/module.ts";
import { ageOn, localParts } from "../../core/time.ts";
import { actionCard, finding, turnView } from "../../ui/blocks.ts";
import {
	ago,
	chips,
	empty,
	hero,
	homeCard,
	html,
	icon,
	markdown,
	moreItems,
	page,
	pill,
	raw,
	rows,
	section,
	shortDate,
} from "../../ui/kit.ts";
import { recentTurns } from "../agent.ts";

/** Core pages: Today, documents, findings, actions, connections, system, about me, digest. */

function greeting(k: Kernel): string {
	const h = localParts(new Date(), k.ctx.cfg.owner.timezone).hour;
	const part =
		h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
	const name = getMe(k.ctx.onto).name ?? k.ctx.cfg.owner.name;
	return `${part}, ${name}.`;
}

export async function todayPage(k: Kernel): Promise<string> {
	const { ctx } = k;
	const today = ctx.today();
	const cards: HomeCard[] = [];
	for (const m of k.modules) {
		if (!m.home) continue;
		try {
			const c = await m.home(ctx);
			if (c) cards.push(c);
		} catch (err) {
			cards.push({
				title: m.title,
				href: `/${m.id}`,
				headline: "Unavailable",
				detail: errorMessage(err),
				tone: "alert",
			});
		}
	}
	const waiting = ctx.actions.list(["proposed"]);
	const urgent = ctx.insights.list({ level: "urgent" });
	const findings = ctx.insights
		.list({ status: ["open"] })
		.filter((i) => i.level !== "urgent")
		.slice(0, 4);
	const turns = recentTurns(ctx.db, 6);
	const dateLine = new Date().toLocaleDateString("en-US", {
		weekday: "long",
		month: "long",
		day: "numeric",
		timeZone: ctx.cfg.owner.timezone,
	});
	const hints = [
		["Log a meal", "I just ate "],
		["How did I sleep?", "How has my sleep been this week?"],
		["Spending", "How much have I spent this month, and on what?"],
		["Get it off my mind", "Something on my mind: "],
		["Order food", "Order me "],
		["Remind me", "Remind me to "],
	];
	const body = html`
		${hero(greeting(k), { eyebrow: dateLine })}
		<form id="capture" class="capture" autocomplete="off">
			<textarea name="text" rows="2" placeholder="Tell me anything, ask anything, or drop a file"></textarea>
			<div id="attachments" class="attachments"></div>
			<div class="capture-bar">
				<label class="icon-button" title="Attach a photo or file">${raw(icon("attach"))}<input id="file" type="file" multiple hidden accept="image/*,application/pdf,.csv,.ofx,.qfx,.json,.zip,.xml,.txt,.md,.xlsx,.fit,.gpx"></label>
				<span class="grow"></span>
				<button class="send" type="submit" aria-label="Send">${raw(icon("send", 18))}</button>
			</div>
		</form>
		<div class="hints">${hints.map(([label, text]) => html`<button type="button" class="hint" data-text="${text ?? ""}">${label}</button>`)}</div>
		<div id="thread" class="thread">${turns.map(turnView)}</div>

		${waiting.length || urgent.length ? section("Needs you", [...waiting.map((a) => actionCard(a, today)), ...urgent.map((i) => finding(i, today))]) : ""}

		${cards.length ? section("Now", html`<div class="cards">${cards.map(homeCard)}</div>`) : ""}

		${
			findings.length
				? section(
						"Worth knowing",
						findings.map((i) => finding(i, today)),
						{ href: "/insights", link: "All findings" },
					)
				: ""
		}
	`;
	return page(ctx, { title: "Today", active: "/", body });
}

export function morePage(k: Kernel): string {
	const items = moreItems(k.ctx);
	return page(k.ctx, {
		title: "More",
		active: "/more",
		body: html`${hero("Everything else")}<div class="more-grid">${items.map((i) => html`<a href="${i.href}">${raw(icon(i.icon, 22))}${i.label}</a>`)}</div>`,
	});
}

const DOMAINS = ["health", "finance", "tax", "admin", "journal", "other"];

export function vaultPage(k: Kernel, q: { q?: string; domain?: string }): string {
	const { ctx } = k;
	const today = ctx.today();
	const docs = q.q
		? ctx.vault.search(q.q, 60)
		: ctx.vault.list({ ...(q.domain ? { domain: q.domain } : {}), limit: 80 });
	const statusTone = {
		pending: "watch",
		understood: "good",
		failed: "alert",
		skipped: "neutral",
		locked: "watch",
	} as const;
	const body = html`
		${hero("Documents", { lede: "Everything you have given me, filed and searchable. Drop files anywhere on this page, or into the Second Brain › Inbox folder in iCloud Drive." })}
		<form method="get"><input class="search" type="search" name="q" value="${q.q ?? ""}" placeholder="Search every document"></form>
		${chips([{ label: "All", href: "/vault", active: !q.domain && !q.q }, ...DOMAINS.map((d) => ({ label: d[0]?.toUpperCase() + d.slice(1), href: `/vault?domain=${d}`, active: q.domain === d }))])}
		${
			docs.length
				? rows(
						docs.map((d) => ({
							lead: raw(icon("file", 18)),
							title: d.title ?? d.filename,
							sub: d.summary ?? d.error ?? d.filename,
							right: d.docDate ? shortDate(d.docDate, today) : ago(d.createdAt, today),
							rightSub:
								d.status === "understood" ? (d.kind ?? "") : pill(d.status, statusTone[d.status]),
							href: `/vault/${d.id}`,
						})),
					)
				: empty(
						"Nothing here yet",
						"Drop a lab report, a bank statement, a tax form, or a photo of a receipt.",
					)
		}`;
	return page(ctx, { title: "Documents", active: "/vault", body });
}

export function documentPage(k: Kernel, id: string): string | null {
	const { ctx } = k;
	const d = ctx.vault.get(id);
	if (!d) return null;
	const isImage = d.mime.startsWith("image/") && d.mime !== "image/heic";
	const preview = isImage
		? html`<img class="preview" src="/file/${d.id}" alt="">`
		: d.mime === "application/pdf"
			? html`<iframe class="preview" src="/file/${d.id}"></iframe>`
			: "";
	const body = html`
		${hero(d.title ?? d.filename, { eyebrow: [d.domain, d.kind, d.docDate].filter(Boolean).join(" · "), lede: d.summary ?? "" })}
		${d.error ? html`<div class="panel tone-alert">${d.error}</div>` : ""}
		${preview}
		${section(
			"Details",
			html`<div class="panel"><dl class="kv">
			<dt>File</dt><dd><a href="/file/${d.id}">${d.filename}</a></dd>
			<dt>Received</dt><dd>${d.createdAt.slice(0, 16).replace("T", " ")} via ${d.origin}</dd>
			<dt>Status</dt><dd>${d.status}</dd>
			${d.note ? html`<dt>Your note</dt><dd>${d.note}</dd>` : ""}
			${d.tags.length ? html`<dt>Tags</dt><dd>${d.tags.join(", ")}</dd>` : ""}
			</dl>
			<div class="finding-actions" style="margin-left:0"><button class="button" data-post="/api/documents/${d.id}/retry" data-done="Reading it again" data-reload>${raw(icon("refresh", 16))} Read again</button></div></div>`,
		)}
		${d.data ? section("What I took from it", html`<pre class="data">${JSON.stringify(d.data, null, 2)}</pre>`) : ""}
		${d.text && !isImage ? section("Text", html`<pre class="data">${d.text.slice(0, 20000)}</pre>`) : ""}`;
	return page(ctx, { title: d.title ?? d.filename, active: "/vault", back: "/vault", body });
}

export function insightsPage(k: Kernel, show: string | undefined): string {
	const { ctx } = k;
	const today = ctx.today();
	const status =
		show === "closed" ? (["done", "dismissed", "resolved"] as const) : (["open", "seen"] as const);
	const list = ctx.insights.list({ status: [...status] });
	const body = html`
		${hero("Findings", { lede: "What I noticed about your health, money, and life. Only what is worth your attention." })}
		${chips([
			{ label: "Open", href: "/insights", active: show !== "closed" },
			{ label: "Closed", href: "/insights?show=closed", active: show === "closed" },
		])}
		${list.length ? list.map((i) => finding(i, today)) : empty("Nothing needs you", "When something does, it shows up here, and only the urgent ones reach your phone.")}`;
	return page(ctx, { title: "Findings", active: "/insights", body });
}

export function insightPage(k: Kernel, id: number): string | null {
	const i = k.ctx.insights.byId(id);
	if (!i) return null;
	if (i.status === "open") k.ctx.insights.setStatus(id, "seen");
	return page(k.ctx, {
		title: i.title,
		active: "/insights",
		back: "/insights",
		body: finding(i, k.ctx.today()),
	});
}

export function actionsPage(k: Kernel): string {
	const { ctx } = k;
	const today = ctx.today();
	const waiting = ctx.actions.list(["proposed"]);
	const rest = ctx.actions.list(["approved", "running", "done", "failed", "cancelled"], 40);
	const catalog = ctx.actions.catalog();
	const body = html`
		${hero("Actions", { lede: "Things I do for you. Anything that spends money or messages a person waits for your approval here." })}
		${
			waiting.length
				? section(
						"Waiting for you",
						waiting.map((a) => actionCard(a, today)),
					)
				: ""
		}
		${section("Recent", rest.length ? rest.map((a) => actionCard(a, today)) : empty("No actions yet", "Ask on the Today page: “order me dinner”, “text Mom on LINE that I land at 6”, “remind me to call the bank”."))}
		${section("What I can do", rows(catalog.map((a) => ({ title: a.id, sub: a.description }))))}`;
	return page(ctx, { title: "Actions", active: "/actions", body });
}

export function connectionsPage(k: Kernel): string {
	const { ctx } = k;
	const groups = k.modules
		.map((m) => ({ m, list: m.connections?.(ctx) ?? [] }))
		.filter((g) => g.list.length > 0);
	const tone = { connected: "good", available: "neutral", error: "alert" } as const;
	const label = { connected: "Connected", available: "Not connected", error: "Error" } as const;
	const pushes = ctx.notify.readyChannels();
	const body = html`
		${hero("Connections", { lede: "Where your data comes from. Each one you connect means less to tell me by hand." })}
		${section(
			"Notifications",
			html`<div class="panel"><p class="prose">${pushes.length ? `Pushes go to: ${pushes.join(", ")}.` : "No push channel is set. Set HA_URL, HA_TOKEN and HA_NOTIFY, or TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID, in .env."}</p></div>`,
		)}
		${groups.map((g) =>
			section(
				g.m.title,
				g.list.map(
					(c) => html`<div class="panel">
				<div class="finding-head"><span class="dot tone-${tone[c.status]}"></span><h3>${c.label}</h3>${pill(label[c.status], tone[c.status])}</div>
				<p class="prose" style="margin:6px 0 0 17px">${c.detail}</p>
				${c.steps?.length && c.status !== "connected" ? html`<ol class="steps" style="margin-left:17px">${c.steps.map((s) => html`<li>${markdown(s)}</li>`)}</ol>` : ""}
			</div>`,
				),
			),
		)}`;
	return page(ctx, { title: "Connections", active: "/connections", body });
}

export function systemPage(k: Kernel): string {
	const { ctx } = k;
	const jobs = ctx.scheduler.status();
	const tone = (s: string | null) => (s === "ok" ? "good" : s === "failed" ? "alert" : "neutral");
	const sched = (j: (typeof jobs)[number]) => {
		const s = j.schedule;
		if ("every" in s) return s.every < 60 ? `every ${s.every} min` : `every ${s.every / 60} h`;
		return `${s.monthDay ? `day ${s.monthDay}, ` : ""}${s.weekday !== undefined ? `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][s.weekday]} ` : "daily "}${s.at}`;
	};
	const body = html`
		${hero("System", { lede: "Every job the system runs on its own, and how its last run went." })}
		${rows(
			jobs.map((j) => ({
				lead: raw(
					`<span class="dot tone-${j.running ? "accent" : j.enabled ? tone(j.lastStatus) : "neutral"}"></span>`,
				),
				title: j.id,
				sub: j.lastError ?? j.lastSummary ?? (j.enabled ? sched(j) : "waiting for its connection"),
				right: j.lastStart ? ago(j.lastStart, ctx.today()) : "never",
				rightSub: html`<button class="button quiet small" data-post="/api/jobs/${j.id}/run" data-done="Started">Run</button>`,
			})),
		)}`;
	return page(ctx, { title: "System", active: "/system", body });
}

export function mePage(k: Kernel): string {
	const { ctx } = k;
	const me = getMe(ctx.onto);
	const body = html`
		${hero("About me", { lede: "The few facts that make the body model and tax rules right. Everything else I learn as we go." })}
		<form class="panel stack" data-json="/api/me" data-done="Saved">
			<label class="field">Name<input name="name" value="${me.name ?? ""}"></label>
			<label class="field">Birth date<input type="date" name="birthDate" value="${me.birthDate ?? ""}"></label>
			<label class="field">Sex (for body formulas and lab ranges)<select name="sex"><option value=""></option><option ${me.sex === "male" ? "selected" : ""}>male</option><option ${me.sex === "female" ? "selected" : ""}>female</option></select></label>
			<label class="field">Height (cm)<input type="number" step="0.1" name="heightCm" value="${me.heightCm?.toString() ?? ""}"></label>
			<label class="field">Where you live<input name="location" value="${me.location ?? ""}" placeholder="City, country"></label>
			<label class="field">Citizenships (comma-separated)<input name="citizenships" value="${(me.citizenships ?? []).join(", ")}" placeholder="US"></label>
			<div><button class="button primary" type="submit">Save</button></div>
		</form>
		${me.birthDate ? html`<p class="muted small">Age ${String(ageOn(me.birthDate, ctx.today()))}.</p>` : ""}
		${section(
			"What I know about you",
			(me.facts ?? []).length
				? rows(
						[...(me.facts ?? [])]
							.reverse()
							.map((f) => ({ title: f.text, right: shortDate(f.at, ctx.today()) })),
					)
				: empty("Nothing yet", "Tell me things on the Today page; facts about you are kept here."),
		)}`;
	return page(ctx, { title: "About me", active: "/me", body });
}

export function digestPage(k: Kernel, day: string): string | null {
	const e = k.ctx.onto.get<{ headline: string; items: { area: string; text: string }[] }>(
		`digest:${day}`,
	);
	if (!e) return null;
	const body = html`${hero(e.title ?? "Your week", { lede: e.props.headline })}
		${rows(e.props.items.map((i) => ({ title: i.text, sub: i.area })))}`;
	return page(k.ctx, { title: "Your week", active: "/insights", body });
}
