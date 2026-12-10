import type { Action } from "../core/actions.ts";
import type { Insight } from "../core/insights.ts";
import type { Tone } from "../core/module.ts";
import type { Turn } from "../surfaces/agent.ts";
import { ago, dot, html, icon, markdown, raw } from "./kit.ts";

/** Shared renderings of core objects, used on Today, module pages, and their own pages. */

const levelTone: Record<Insight["level"], Tone> = {
	urgent: "alert",
	digest: "watch",
	info: "neutral",
};

export function finding(i: Insight, today: string) {
	return html`<article class="finding" data-remove-on-done>
		<div class="finding-head">${dot(levelTone[i.level])}<h3><a href="/insights/${String(i.id)}">${i.title}</a></h3></div>
		<p>${i.body}</p>
		${i.evidence?.length ? html`<ul class="evidence">${i.evidence.map((e) => html`<li>${e}</li>`)}</ul>` : ""}
		<div class="finding-actions">
			${(i.suggestions ?? []).map((s) =>
				s.action
					? html`<button class="button primary" data-post="/api/insights/${String(i.id)}/act" data-body="${JSON.stringify({ label: s.label })}" data-done="Queued">${s.label}</button>`
					: s.href
						? html`<a class="button" href="${s.href}">${s.label}</a>`
						: "",
			)}
			<button class="button" data-post="/api/insights/${String(i.id)}/done" data-done="Marked done">${raw(icon("check", 16))} Done</button>
			<button class="button quiet" data-post="/api/insights/${String(i.id)}/dismissed" data-done="Dismissed">Dismiss</button>
		</div>
		<div class="finding-meta">${i.module} · ${ago(i.updatedAt.slice(0, 10), today)}</div>
	</article>`;
}

const actionTone: Record<Action["status"], Tone> = {
	proposed: "watch",
	approved: "accent" as Tone,
	running: "accent" as Tone,
	done: "good",
	failed: "alert",
	cancelled: "neutral",
};

export function actionCard(a: Action, today: string) {
	const params = Object.entries(a.params)
		.filter(([, v]) => v !== null && v !== undefined && v !== "")
		.map(([k, v]) => html`<dt>${k}</dt><dd>${typeof v === "string" ? v : JSON.stringify(v)}</dd>`);
	return html`<article class="finding" ${a.status === "proposed" ? raw("data-remove-on-done") : ""}>
		<div class="finding-head">${dot(actionTone[a.status])}<h3>${a.title}</h3><span class="pill tone-${actionTone[a.status]}">${a.status}</span></div>
		${params.length ? html`<dl class="kv" style="margin:10px 0 0 17px">${params}</dl>` : ""}
		${a.result ? html`<div class="prose" style="margin:10px 0 0 17px">${markdown(a.result.summary)}</div>` : ""}
		${a.error ? html`<p class="tone-alert">${a.error}</p>` : ""}
		${
			a.status === "proposed"
				? html`<div class="finding-actions">
				<button class="button primary" data-post="/api/actions/${String(a.id)}/approve" data-done="Approved. Running.">${raw(icon("check", 16))} Approve</button>
				<button class="button quiet" data-post="/api/actions/${String(a.id)}/cancel" data-done="Declined">Decline</button>
			</div>`
				: ""
		}
		<div class="finding-meta">${a.adapter} · ${ago(a.createdAt.slice(0, 10), today)}</div>
	</article>`;
}

export function turnView(t: Turn) {
	if (t.role === "owner") {
		return html`<div class="turn owner">${t.text}${
			t.attachments.length
				? html`<div class="files">${t.attachments.map((a) => html`<a href="/vault/${a.id}">${a.filename}</a> `)}</div>`
				: ""
		}</div>`;
	}
	if (t.status === "thinking") {
		return html`<div class="turn brain" data-thinking data-id="${String(t.id)}"><span class="thinking"><i></i><i></i><i></i></span></div>`;
	}
	return html`<div class="turn brain ${t.status === "failed" ? "failed" : ""}" data-id="${String(t.id)}">${markdown(t.text)}</div>`;
}
