import type { Ctx } from "../../core/context.ts";
import type { Tone } from "../../core/module.ts";
import { daysBetween } from "../../core/time.ts";
import {
	empty,
	hero,
	html,
	icon,
	page,
	pill,
	raw,
	rows,
	section,
	shortDate,
} from "../../ui/kit.ts";
import { listDeadlines } from "./deadlines.ts";

const RECORDS = [
	{ type: "id_document", label: "IDs", date: "expires" },
	{ type: "insurance_policy", label: "Insurance", date: "renewal" },
	{ type: "contract", label: "Leases and contracts", date: "end" },
	{ type: "warranty", label: "Warranties", date: "warrantyEnds" },
	{ type: "bill", label: "Recent bills", date: "due" },
] as const;

function leftLabel(left: number): { text: string; tone: Tone } {
	if (left < 0) return { text: `${-left}d overdue`, tone: "alert" };
	if (left === 0) return { text: "today", tone: "alert" };
	return { text: `${left}d`, tone: left <= 7 ? "alert" : left <= 30 ? "watch" : "neutral" };
}

export function adminPage(ctx: Ctx): string {
	const today = ctx.today();
	const open = listDeadlines(ctx, "open");
	const snoozed = listDeadlines(ctx, "snoozed");
	const upcoming = open.map((d) => {
		const left = leftLabel(daysBetween(today, d.props.due));
		return html`<article class="finding" data-remove-on-done>
			<div class="finding-head"><span class="dot tone-${left.tone}"></span><h3>${d.props.title}</h3>${pill(left.text, left.tone)}</div>
			<p>${shortDate(d.props.due, today)} · ${d.props.kind}${d.props.note ? ` · ${d.props.note}` : ""}</p>
			<div class="finding-actions">
				<button class="button primary" data-post="/admin/api/deadlines/${d.id}/done" data-done="Done">${raw(icon("check", 16))} Done</button>
				<button class="button quiet" data-post="/admin/api/deadlines/${d.id}/snooze" data-done="Hidden for a week">Snooze a week</button>
				${d.props.docId ? html`<a class="button quiet" href="/vault/${d.props.docId}">Document</a>` : ""}
			</div>
		</article>`;
	});
	const records = RECORDS.map((r) => {
		const list = ctx.onto.list(r.type, { limit: 30 });
		if (list.length === 0) return "";
		return section(
			r.label,
			rows(
				list.map((e) => {
					const when = e.props[r.date];
					return {
						title: e.title ?? r.label,
						sub: typeof e.props.coverage === "string" ? e.props.coverage : undefined,
						right: typeof when === "string" ? shortDate(when, today) : "",
						rightSub: typeof when === "string" ? leftLabel(daysBetween(today, when)).text : "",
						...(typeof e.props.docId === "string" ? { href: `/vault/${e.props.docId}` } : {}),
					};
				}),
			),
		);
	});
	const body = html`
		${hero("Life admin", { lede: "Renewals, expiries, bills, and notice dates. Drop in a passport, a lease, or a bill and I track every date in it." })}
		${section("Coming up", upcoming.length ? upcoming : empty("Nothing due", "Photograph your passport, residence permit, lease, or insurance card and I find the dates."))}
		${section(
			"Add a date",
			html`<form class="panel stack" data-json="/admin/api/deadlines" data-done="Added" data-reload>
				<label class="field">What<input name="title" required placeholder="Renew ARC"></label>
				<label class="field">By<input name="due" type="date" required></label>
				<label class="field">Kind<select name="kind"><option>renewal</option><option>expiry</option><option>payment</option><option>notice</option><option>follow-up</option></select></label>
				<label class="field">Note<input name="note" placeholder="Optional"></label>
				<div><button class="button primary" type="submit">Add</button></div>
			</form>`,
		)}
		${records}
		${snoozed.length ? section("Snoozed", rows(snoozed.map((d) => ({ title: d.props.title, sub: `back ${shortDate(d.props.snoozedUntil ?? d.props.due, today)}`, right: shortDate(d.props.due, today) })))) : ""}`;
	return page(ctx, { title: "Life admin", active: "/admin", body });
}
