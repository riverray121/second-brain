import { randomUUID } from "node:crypto";
import type { Ctx } from "../../core/context.ts";
import type { InsightLevel } from "../../core/insights.ts";
import type { Entity } from "../../core/ontology.ts";
import { addDays, daysBetween } from "../../core/time.ts";

/**
 * Deadlines: every date in the owner's life admin that needs action. Each one raises at most three
 * findings as it approaches (90 days: info, 30: digest, 7 or overdue: urgent); each stage has its
 * own key, so each pushes at most once, and finishing the deadline resolves them all.
 */

export const SOURCE = "admin";

export type DeadlineKind = "renewal" | "expiry" | "payment" | "notice" | "follow-up";
export type DeadlineStatus = "open" | "done" | "snoozed";

export interface DeadlineProps extends Record<string, unknown> {
	title: string;
	due: string;
	kind: DeadlineKind;
	status: DeadlineStatus;
	note: string | null;
	docId: string | null;
	snoozedUntil: string | null;
	doneDay: string | null;
}

export type Deadline = Entity<DeadlineProps>;

export type NoticeUnit = "days" | "weeks" | "months";

/** The last day to act: the end date minus a notice period. Months step by calendar month. */
export function noticeDate(end: string, amount: number, unit: NoticeUnit): string {
	if (unit === "days") return addDays(end, -amount);
	if (unit === "weeks") return addDays(end, -7 * amount);
	const [y, m, d] = end.split("-").map(Number);
	if (!y || !m || !d) throw new Error(`bad date ${end}`);
	const target = new Date(Date.UTC(y, m - 1 - amount, 1));
	const lastDay = new Date(
		Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
	).getUTCDate();
	target.setUTCDate(Math.min(d, lastDay));
	return target.toISOString().slice(0, 10);
}

export interface Stage {
	id: "90d" | "30d" | "7d";
	level: InsightLevel;
}

export function stageFor(daysLeft: number): Stage | null {
	if (daysLeft <= 7) return { id: "7d", level: "urgent" };
	if (daysLeft <= 30) return { id: "30d", level: "digest" };
	if (daysLeft <= 90) return { id: "90d", level: "info" };
	return null;
}

/** Days past due after which a date found in a new document is treated as history. */
export const HISTORY_DAYS = 30;

const prefix = (d: Deadline) => `admin.deadline.${d.key}.`;

export function upsertDeadline(
	ctx: Ctx,
	input: {
		key?: string;
		title: string;
		due: string;
		kind: DeadlineKind;
		note?: string | null;
		docId?: string | null;
	},
): Deadline {
	const key = input.key ?? `m${randomUUID().slice(0, 8)}`;
	const existing = ctx.onto.get<DeadlineProps>(`deadline:${key}`);
	// A date already well past when its document first arrives is history (a visa from an old trip,
	// a replaced card), not something to act on; it is recorded as done.
	const history =
		!existing && Boolean(input.docId) && daysBetween(input.due, ctx.today()) > HISTORY_DAYS;
	const d = ctx.onto.upsert<DeadlineProps>({
		type: "deadline",
		key,
		title: input.title,
		source: SOURCE,
		props: {
			title: input.title,
			due: input.due,
			kind: input.kind,
			status: existing?.props.status ?? (history ? "done" : "open"),
			note: input.note ?? null,
			docId: input.docId ?? null,
			snoozedUntil: existing?.props.snoozedUntil ?? null,
			doneDay: existing?.props.doneDay ?? (history ? ctx.today() : null),
		},
	});
	if (input.docId) ctx.onto.link(d.id, "from", `document:${input.docId}`);
	stage(ctx, d, ctx.today());
	return d;
}

export function setStatus(ctx: Ctx, d: Deadline, status: DeadlineStatus, until?: string): Deadline {
	if (status === "snoozed" && !until) throw new Error("snoozing needs a date");
	const saved = ctx.onto.upsert<DeadlineProps>({
		type: "deadline",
		key: d.key,
		source: SOURCE,
		props: {
			...d.props,
			status,
			snoozedUntil: status === "snoozed" ? (until ?? null) : null,
			doneDay: status === "done" ? ctx.today() : null,
		},
	});
	stage(ctx, saved, ctx.today());
	return saved;
}

/** Raises the finding for a deadline's current stage and resolves every other stage. */
export function stage(ctx: Ctx, d: Deadline, today: string): Stage | null {
	if (d.props.status === "snoozed" && d.props.snoozedUntil && d.props.snoozedUntil <= today) {
		d = ctx.onto.upsert<DeadlineProps>({
			type: "deadline",
			key: d.key,
			source: SOURCE,
			props: { ...d.props, status: "open", snoozedUntil: null },
		});
	}
	if (d.props.status !== "open") {
		ctx.insights.resolveMissing(prefix(d), new Set());
		return null;
	}
	const left = daysBetween(today, d.props.due);
	const s = stageFor(left);
	const key = s ? `${prefix(d)}${s.id}` : "";
	ctx.insights.resolveMissing(prefix(d), new Set(s ? [key] : []));
	if (!s) return null;
	ctx.insights.raise({
		key,
		module: "admin",
		level: s.level,
		title: d.props.title,
		body:
			left < 0
				? `Was due ${d.props.due}, ${-left} day${left === -1 ? "" : "s"} ago.`
				: left === 0
					? `Due today, ${d.props.due}.`
					: `Due ${d.props.due}, in ${left} day${left === 1 ? "" : "s"}.${d.props.note ? ` ${d.props.note}` : ""}`,
		suggestions: [
			{ label: "Open life admin", href: "/admin" },
			...(d.props.docId ? [{ label: "See document", href: `/vault/${d.props.docId}` }] : []),
		],
	});
	return s;
}

export function listDeadlines(ctx: Ctx, status?: DeadlineStatus): Deadline[] {
	return ctx.onto.list<DeadlineProps>("deadline", {
		...(status ? { where: { "$.status": status } } : {}),
		orderBy: "$.due",
		desc: false,
		limit: 500,
	});
}
