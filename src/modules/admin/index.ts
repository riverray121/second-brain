import type { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { BrainModule } from "../../core/module.ts";
import { addDays, daysBetween } from "../../core/time.ts";
import { tool } from "../../core/tool.ts";
import {
	type Deadline,
	type DeadlineProps,
	listDeadlines,
	setStatus,
	stage,
	upsertDeadline,
} from "./deadlines.ts";
import { adminExtractors } from "./extractors.ts";
import { adminPage } from "./views.ts";

const Kind = z.enum(["renewal", "expiry", "payment", "notice", "follow-up"]);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const view = (d: Deadline) => ({ id: d.id, ...d.props });

function requireDeadline(ctx: Ctx, id: string): Deadline {
	const d = ctx.onto.get<DeadlineProps>(id);
	if (d?.type !== "deadline") throw new Error(`no deadline ${id}`);
	return d;
}

function routes(app: Hono, ctx: Ctx): void {
	app.get("/", (c) => c.html(adminPage(ctx)));
	app.post("/api/deadlines", async (c) => {
		const b = z
			.object({ title: z.string().min(1), due: Day, kind: Kind, note: z.string().optional() })
			.parse(await c.req.json());
		return c.json(view(upsertDeadline(ctx, { ...b, note: b.note || null })));
	});
	app.post("/api/deadlines/:id/done", (c) =>
		c.json(view(setStatus(ctx, requireDeadline(ctx, c.req.param("id")), "done"))),
	);
	app.post("/api/deadlines/:id/snooze", (c) =>
		c.json(
			view(
				setStatus(ctx, requireDeadline(ctx, c.req.param("id")), "snoozed", addDays(ctx.today(), 7)),
			),
		),
	);
}

export const adminModule: BrainModule = {
	id: "admin",
	title: "Life admin",
	description:
		"IDs, insurance, leases and contracts, bills, and warranties, and every deadline they imply, surfaced 90, 30, and 7 days ahead.",
	icon: "admin",
	nav: 6,

	extractors: adminExtractors,

	jobs: (ctx) => [
		{
			id: "admin.deadlines",
			schedule: { at: "08:30" },
			run: async () => {
				const today = ctx.today();
				const staged = [...listDeadlines(ctx, "open"), ...listDeadlines(ctx, "snoozed")]
					.map((d) => stage(ctx, d, today))
					.filter(Boolean).length;
				return staged ? `${staged} deadline(s) within 90 days` : undefined;
			},
		},
	],

	tools: (server, ctx) => {
		tool(
			server,
			"deadlines",
			"The owner's life-admin deadlines (renewals, expiries, payments, notice dates, follow-ups), soonest first.",
			{ status: z.enum(["open", "done", "snoozed"]).optional() },
			({ status }) => listDeadlines(ctx, status ?? "open").map(view),
		);
		tool(
			server,
			"add_deadline",
			"Adds a deadline the owner mentions ('renew my ARC by March 3', 'cancel the gym before the 15th').",
			{ title: z.string(), due: Day, kind: Kind, note: z.string().optional() },
			({ title, due, kind, note }) =>
				view(upsertDeadline(ctx, { title, due, kind, note: note ?? null })),
		);
		tool(
			server,
			"complete_deadline",
			"Marks a deadline done.",
			{ id: z.string().describe("deadline:<key>") },
			({ id }) => view(setStatus(ctx, requireDeadline(ctx, id), "done")),
		);
		tool(
			server,
			"snooze_deadline",
			"Hides a deadline until a date; it returns then.",
			{ id: z.string(), until: Day },
			({ id, until }) => view(setStatus(ctx, requireDeadline(ctx, id), "snoozed", until)),
		);
	},

	routes,

	home: async (ctx) => {
		const today = ctx.today();
		const next = listDeadlines(ctx, "open")[0];
		if (!next) return null;
		const left = daysBetween(today, next.props.due);
		if (left > 60) return null;
		return {
			title: "Life admin",
			href: "/admin",
			headline: left < 0 ? `${-left}d overdue` : left === 0 ? "Due today" : `${left} days`,
			detail: next.props.title,
			tone: left <= 7 ? "alert" : left <= 30 ? "watch" : "neutral",
		};
	},

	brief: async (ctx) => {
		const today = ctx.today();
		const soon = listDeadlines(ctx, "open").filter((d) => d.props.due <= addDays(today, 90));
		const ids = ctx.onto.list("id_document", { limit: 20 });
		return [
			soon.length
				? `Deadlines in the next 90 days:\n${soon.map((d) => `- ${d.props.due} (${daysBetween(today, d.props.due)}d): ${d.props.title}`).join("\n")}`
				: "No deadlines in the next 90 days.",
			ids.length
				? `ID documents on file: ${ids.map((e) => `${e.title} expires ${String(e.props.expires ?? "unknown")}`).join("; ")}.`
				: "No ID documents on file.",
		].join("\n");
	},
};
