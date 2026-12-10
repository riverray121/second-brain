import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { secret } from "../../core/env.ts";
import { errorMessage, log } from "../../core/log.ts";
import type { BrainModule, Extractor } from "../../core/module.ts";
import { addDays, daysBetween, isoWeek } from "../../core/time.ts";
import { tool } from "../../core/tool.ts";
import { journalSeries } from "./series.ts";
import {
	type EntryProps,
	enrich,
	entries,
	type LoopProps,
	type LoopVerb,
	notionCreatePayload,
	notionHash,
	notionProperties,
	openLoops,
	saveLoop,
	transition,
	writeEntry,
} from "./store.ts";
import { journalRoutes } from "./views.ts";

const typed = <S extends z.ZodType>(e: Extractor<S>) => e as unknown as Extractor;

const Page = z.object({
	text: z.string().describe("The full handwritten or printed text, transcribed faithfully"),
	date: z.string().nullable().describe("The date written on the page, YYYY-MM-DD, or null"),
});

/** Writes an entry and reads it at once; a failed reading leaves the entry for the backlog job. */
export async function writeAndEnrich(
	ctx: Ctx,
	input: { text: string; at?: string; origin: string; docId?: string | null },
) {
	const entry = writeEntry(ctx, input);
	const loops = await enrich(ctx, entry.id);
	return { entry: ctx.onto.get<EntryProps>(entry.id) ?? entry, loops };
}

function loopView(l: { id: string; props: LoopProps }) {
	return { id: l.id, ...l.props };
}

/** Loops whose check date has come become findings; a weekly review lists loops open 14+ days. */
export function reviewLoops(ctx: Ctx, today: string): string {
	const open = openLoops(ctx);
	let due = 0;
	for (const l of open) {
		if (!l.props.nextCheck || l.props.nextCheck > today) continue;
		due++;
		ctx.insights.raise({
			key: `journal.loop-check.${l.key}.${l.props.nextCheck}`,
			module: "journal",
			level: "info",
			title: l.props.action ?? `Check on: ${l.props.text}`,
			body: `From your journal on ${l.props.createdDay}: ${l.props.text}.`,
			suggestions: [{ label: "Open loops", href: "/journal/loops" }],
		});
	}
	return `${due} loop(s) due`;
}

export function weeklyLoopReview(ctx: Ctx, today: string, week: string): boolean {
	const old = openLoops(ctx).filter((l) => daysBetween(l.props.createdDay, today) >= 14);
	if (old.length === 0) return false;
	ctx.insights.raise({
		key: `journal.loop-review.${week}`,
		module: "journal",
		level: "digest",
		title: `${old.length} open loop${old.length === 1 ? "" : "s"} older than two weeks`,
		body: "Close what is done and park what you cannot change, so it stops taking space.",
		evidence: old.slice(0, 6).map((l) => `${l.props.text} (since ${l.props.createdDay})`),
		suggestions: [{ label: "Review loops", href: "/journal/loops" }],
	});
	return true;
}

async function notionSync(ctx: Ctx): Promise<string | undefined> {
	const token = secret("NOTION_TOKEN");
	const db = secret("NOTION_JOURNAL_DB");
	if (!token || !db) return undefined;
	const headers = {
		authorization: `Bearer ${token}`,
		"notion-version": "2022-06-28",
		"content-type": "application/json",
	};
	let pushed = 0;
	for (const e of ctx.onto.list<EntryProps>("journal_entry", { limit: 500 })) {
		if (!e.props.enriched) continue;
		const hash = notionHash(e.props);
		if (e.props.notionHash === hash) continue;
		const res = e.props.notionPageId
			? await fetch(`https://api.notion.com/v1/pages/${e.props.notionPageId}`, {
					method: "PATCH",
					headers,
					body: JSON.stringify({ properties: notionProperties(e.props) }),
					signal: AbortSignal.timeout(20_000),
				})
			: await fetch("https://api.notion.com/v1/pages", {
					method: "POST",
					headers,
					body: JSON.stringify(notionCreatePayload(e.props, db)),
					signal: AbortSignal.timeout(20_000),
				});
		if (!res.ok) throw new Error(`notion ${res.status}: ${(await res.text()).slice(0, 400)}`);
		const page = (await res.json()) as { id: string };
		ctx.onto.upsert<EntryProps>({
			type: "journal_entry",
			key: e.key,
			source: "journal",
			merge: true,
			props: { ...e.props, notionPageId: page.id, notionHash: hash },
		});
		pushed++;
	}
	return pushed ? `mirrored ${pushed} entr${pushed === 1 ? "y" : "ies"} to Notion` : undefined;
}

export const journalModule: BrainModule = {
	dailySeries: journalSeries,
	id: "journal",
	title: "Journal",
	description:
		"Diary entries in the owner's words, mood and energy over time, and the open loops (worries, to-dos, ideas, waiting-ons) pulled from them, each with a decision so it can be let go.",
	icon: "journal",
	nav: 3,

	extractors: (ctx) => [
		typed({
			kind: "journal_page",
			domain: "journal",
			description:
				"A photo or scan of a handwritten diary page, notebook page, or personal notes the owner wrote.",
			prompt:
				"Transcribe the page faithfully, keeping line breaks between thoughts. Do not summarize.",
			schema: Page,
			apply: async (doc, data) => {
				const at = data.date ? `${data.date}T12:00:00.000Z` : doc.createdAt;
				const { entry, loops } = await writeAndEnrich(ctx, {
					text: data.text,
					at,
					origin: "page",
					docId: doc.id,
				});
				return `Journal entry for ${entry.props.day}${loops.length ? `, ${loops.length} open loop(s)` : ""}`;
			},
		}),
	],

	jobs: (ctx) => [
		{
			id: "journal.backlog",
			schedule: { every: 10 },
			run: async () => {
				const pending = ctx.onto
					.list<EntryProps>("journal_entry", { where: { "$.enriched": 0 }, limit: 10 })
					.filter((e) => !e.props.enriched);
				for (const e of pending) await enrich(ctx, e.id);
				return pending.length
					? `read ${pending.length} entr${pending.length === 1 ? "y" : "ies"}`
					: undefined;
			},
		},
		{
			id: "journal.loops",
			schedule: { at: "09:00" },
			run: async () => reviewLoops(ctx, ctx.today()),
		},
		{
			id: "journal.review",
			schedule: { at: "09:30", weekday: 0 },
			run: async () =>
				weeklyLoopReview(ctx, ctx.today(), isoWeek(ctx.today()))
					? "weekly loop review raised"
					: undefined,
		},
		{
			id: "journal.notion",
			schedule: { every: 15 },
			enabled: () => Boolean(secret("NOTION_TOKEN") && secret("NOTION_JOURNAL_DB")),
			run: () => notionSync(ctx),
		},
	],

	tools: (server, ctx) => {
		tool(
			server,
			"journal_write",
			"Stores a journal entry in the owner's words (a feeling, a worry, a thought, a day recap), reads its mood and themes, and pulls out open loops with a decision for each. Use for anything the owner wants off their mind.",
			{ text: z.string(), at: z.string().optional().describe("ISO instant; default now") },
			async ({ text, at }) => {
				const { entry, loops } = await writeAndEnrich(ctx, {
					text,
					...(at ? { at } : {}),
					origin: "mcp",
				});
				return { entry: { id: entry.id, ...entry.props }, loops: loops.map(loopView) };
			},
		);
		tool(
			server,
			"journal_search",
			"Searches journal entries by words in their text, themes, people, or places.",
			{ query: z.string() },
			({ query }) => {
				const q = query.toLowerCase();
				return ctx.onto
					.list<EntryProps>("journal_entry", { limit: 2000 })
					.filter((e) =>
						[e.props.text, ...e.props.themes, ...e.props.people, ...e.props.places].some((s) =>
							s.toLowerCase().includes(q),
						),
					)
					.slice(0, 30)
					.map((e) => ({ id: e.id, ...e.props }));
			},
		);
		tool(
			server,
			"journal_entries",
			"Journal entries between two dates, newest first.",
			{ from: z.string(), to: z.string().optional() },
			({ from, to }) =>
				entries(ctx, from, to ?? ctx.today()).map((e) => ({ id: e.id, ...e.props })),
		);
		tool(
			server,
			"loops",
			"The owner's open loops (worries, to-dos, ideas, waiting-ons), or parked or done ones.",
			{ status: z.enum(["open", "parked", "done"]).optional() },
			({ status }) =>
				ctx.onto
					.list<LoopProps>("loop", { where: { "$.status": status ?? "open" }, limit: 200 })
					.map(loopView),
		);
		tool(
			server,
			"update_loop",
			"Closes, parks, reopens, or snoozes a loop. Snooze moves its check date (default a week).",
			{
				id: z.string().describe("loop:<key>"),
				verb: z.enum(["done", "park", "reopen", "snooze"]),
				until: z.string().optional().describe("YYYY-MM-DD for snooze"),
			},
			({ id, verb, until }) => {
				const l = ctx.onto.get<LoopProps>(id);
				if (l?.type !== "loop") throw new Error(`no loop ${id}`);
				return loopView(saveLoop(ctx, l, transition(l.props, verb, ctx.today(), until)));
			},
		);
	},

	routes: (app, ctx) =>
		journalRoutes(app, ctx, {
			write: (text) => {
				const entry = writeEntry(ctx, { text, origin: "app" });
				enrich(ctx, entry.id).catch((err) =>
					log.warn("journal enrich deferred to backlog", {
						id: entry.id,
						error: errorMessage(err),
					}),
				);
				return entry;
			},
			loopVerb: (id: string, verb: LoopVerb) => {
				const l = ctx.onto.get<LoopProps>(id);
				if (l?.type !== "loop") throw new Error(`no loop ${id}`);
				return saveLoop(ctx, l, transition(l.props, verb, ctx.today()));
			},
		}),

	home: async (ctx) => {
		const open = openLoops(ctx);
		const today = ctx.today();
		const mood = ctx.onto.daily("mind.mood", "avg", addDays(today, -13), today);
		const last = ctx.onto.latest("mind.mood");
		if (open.length === 0 && !last) return null;
		const due = open.filter((l) => l.props.nextCheck && l.props.nextCheck <= today).length;
		return {
			title: "Mind",
			href: "/journal",
			headline: open.length
				? `${open.length} open loop${open.length === 1 ? "" : "s"}`
				: `Mood ${last?.value}/5`,
			detail: due
				? `${due} to look at today`
				: open.length
					? "Nothing due today"
					: `Last entry ${last?.day}`,
			tone: due || (!open.length && (last?.value ?? 3) <= 2) ? "watch" : "good",
			spark: mood.map((d) => d.value),
		};
	},

	brief: async (ctx) => {
		const today = ctx.today();
		const mood = ctx.onto.daily("mind.mood", "avg", addDays(today, -13), today);
		const recent = mood.filter((d) => d.day > addDays(today, -7));
		const before = mood.filter((d) => d.day <= addDays(today, -7));
		const avg = (xs: { value: number }[]) =>
			xs.length ? (xs.reduce((s, d) => s + d.value, 0) / xs.length).toFixed(1) : "n/a";
		const open = openLoops(ctx);
		const n = entries(ctx, addDays(today, -6), today).length;
		return [
			`${n} journal entr${n === 1 ? "y" : "ies"} in the last 7 days. Mood (1-5): last 7 days ${avg(recent)}, the 7 before ${avg(before)}.`,
			open.length
				? `Open loops (${open.length}):\n${open
						.slice(0, 12)
						.map(
							(l) =>
								`- [${l.props.kind}] ${l.props.text}${l.props.nextCheck ? ` (check ${l.props.nextCheck})` : ""}`,
						)
						.join("\n")}`
				: "No open loops.",
		].join("\n");
	},

	connections: () => {
		const ready = Boolean(secret("NOTION_TOKEN") && secret("NOTION_JOURNAL_DB"));
		return [
			{
				id: "notion",
				label: "Notion journal mirror",
				status: ready ? "connected" : "available",
				detail: ready
					? "New and changed entries are copied to your Notion database every 15 minutes. The journal here stays the source of truth."
					: "Optional. Copies every journal entry into a Notion database so you can read and browse it there.",
				steps: [
					"Create an internal integration at [notion.so/my-integrations](https://www.notion.so/my-integrations) and copy its secret.",
					"Create a Notion database with properties Name (title), Date (date), Mood (number), Themes (multi-select), and share it with the integration (••• › Connections).",
					"Put `NOTION_TOKEN=<secret>` and `NOTION_JOURNAL_DB=<database id from its URL>` in the Second Brain `.env`.",
				],
			},
		];
	},
};
