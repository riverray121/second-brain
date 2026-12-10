import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { Entity } from "../../core/ontology.ts";
import { addDays, localDay, nowIso } from "../../core/time.ts";

/**
 * Journal entries are the owner's own words, kept verbatim. One model call adds mood, energy,
 * themes, people and places, and pulls out open loops: worries, to-dos, ideas, and things the owner
 * waits on. Every loop gets a decision so the owner can let it go: an action, a date to check back,
 * or nothing to do (parked, with the reason).
 */

export const SOURCE = "journal";

export interface EntryProps extends Record<string, unknown> {
	at: string;
	day: string;
	text: string;
	mood: number | null;
	energy: number | null;
	themes: string[];
	people: string[];
	places: string[];
	summary: string | null;
	enriched: boolean;
	origin: string;
	docId: string | null;
	notionPageId?: string;
	notionHash?: string;
}

export type LoopKind = "worry" | "todo" | "idea" | "waiting";
export type LoopStatus = "open" | "parked" | "done";

export interface LoopProps extends Record<string, unknown> {
	kind: LoopKind;
	text: string;
	status: LoopStatus;
	/** What to do, when there is something to do. */
	action: string | null;
	/** When to look at it again, YYYY-MM-DD. */
	nextCheck: string | null;
	/** Why it can be let go, for parked loops. */
	reason: string | null;
	entryId: string;
	createdDay: string;
	closedDay: string | null;
}

export type Entry = Entity<EntryProps>;
export type Loop = Entity<LoopProps>;

export function writeEntry(
	ctx: Ctx,
	input: { text: string; at?: string; origin: string; docId?: string | null },
): Entry {
	const at = input.at ?? nowIso();
	const key = `${at.slice(0, 10)}-${randomUUID().slice(0, 8)}`;
	const entry = ctx.onto.upsert<EntryProps>({
		type: "journal_entry",
		key,
		title: input.text.slice(0, 80),
		source: SOURCE,
		props: {
			at,
			day: localDay(at, ctx.cfg.owner.timezone),
			text: input.text,
			mood: null,
			energy: null,
			themes: [],
			people: [],
			places: [],
			summary: null,
			enriched: false,
			origin: input.origin,
			docId: input.docId ?? null,
		},
	});
	if (input.docId) ctx.onto.link(entry.id, "from", `document:${input.docId}`);
	return entry;
}

const Enrichment = z.object({
	mood: z
		.number()
		.int()
		.min(1)
		.max(5)
		.nullable()
		.describe("1 very low to 5 very good; null if the text gives no sign"),
	energy: z.number().int().min(1).max(5).nullable(),
	themes: z
		.array(z.string())
		.max(5)
		.describe("Short lowercase themes, e.g. work, money, family, health, sleep"),
	people: z.array(z.string()),
	places: z.array(z.string()),
	summary: z.string().describe("One plain sentence"),
	loops: z.array(
		z.object({
			kind: z.enum(["worry", "todo", "idea", "waiting"]),
			text: z.string().describe("The loop in a few words, in the owner's terms"),
			decision: z.enum(["action", "check_back", "nothing"]),
			action: z.string().nullable().describe("The concrete next step when decision is action"),
			nextCheck: z
				.string()
				.nullable()
				.describe("YYYY-MM-DD to look again, for action or check_back"),
			reason: z
				.string()
				.nullable()
				.describe("For nothing: the plain reason it needs no more thought"),
		}),
	),
	closes: z
		.array(z.string())
		.describe("Ids of the open loops listed below that this entry says are handled"),
});

const ENRICH_SYSTEM = `You read one entry from a person's private journal. They write here to get things off their mind.
Rate mood and energy only from what the text shows. Pull out open loops: worries, to-dos, ideas worth keeping, and things they are waiting on. Skip anything already finished.
For each loop decide one of:
- action: there is a concrete next step; give it and a date to do it by.
- check_back: nothing to do now but it should be looked at on a date (a test result, a reply, a deadline).
- nothing: thinking more will not change it; give the plain reason so they can let it go.
Never diagnose, never moralize. Plain words.`;

/** Adds the model's reading to an entry and records its loops. Returns the loops it created. */
export async function enrich(ctx: Ctx, entryId: string): Promise<Loop[]> {
	const entry = ctx.onto.get<EntryProps>(entryId);
	if (!entry) throw new Error(`no journal entry ${entryId}`);
	const open = openLoops(ctx);
	const out = await ctx.llm.json({
		name: "journal-enrich",
		system: ENRICH_SYSTEM,
		prompt: [
			`Today: ${ctx.today()}. Entry written ${entry.props.day}.`,
			open.length
				? `Open loops (id: text):\n${open.map((l) => `${l.id}: ${l.props.text}`).join("\n")}`
				: null,
			`Entry:\n${entry.props.text}`,
		]
			.filter(Boolean)
			.join("\n\n"),
		schema: Enrichment,
		effort: "low",
	});
	return applyEnrichment(ctx, entry, out);
}

export function applyEnrichment(ctx: Ctx, entry: Entry, out: z.infer<typeof Enrichment>): Loop[] {
	ctx.onto.upsert<EntryProps>({
		type: "journal_entry",
		key: entry.key,
		source: SOURCE,
		merge: true,
		props: {
			...entry.props,
			mood: out.mood,
			energy: out.energy,
			themes: out.themes,
			people: out.people,
			places: out.places,
			summary: out.summary,
			enriched: true,
		},
	});
	for (const [metric, value] of [
		["mind.mood", out.mood],
		["mind.energy", out.energy],
	] as const) {
		if (value !== null)
			ctx.onto.observe({
				metric,
				at: entry.props.at,
				value,
				unit: "1-5",
				entityId: entry.id,
				source: SOURCE,
			});
	}
	const today = ctx.today();
	for (const id of out.closes) {
		const l = ctx.onto.get<LoopProps>(id);
		if (l?.type === "loop" && l.props.status !== "done")
			saveLoop(ctx, l, transition(l.props, "done", today));
	}
	return out.loops.map((x, i) => {
		const props: LoopProps = {
			kind: x.kind,
			text: x.text,
			status: x.decision === "nothing" ? "parked" : "open",
			action: x.action,
			nextCheck: x.decision === "nothing" ? null : (x.nextCheck ?? addDays(today, 7)),
			reason: x.reason,
			entryId: entry.id,
			createdDay: entry.props.day,
			closedDay: null,
		};
		const loop = ctx.onto.upsert<LoopProps>({
			type: "loop",
			key: `${entry.key}-${i}`,
			title: x.text,
			source: SOURCE,
			props,
		});
		ctx.onto.link(loop.id, "from", entry.id);
		return loop;
	});
}

export type LoopVerb = "done" | "park" | "reopen" | "snooze";

/** The next state of a loop. Snoozing moves its check date a week past today. */
export function transition(p: LoopProps, verb: LoopVerb, today: string, until?: string): LoopProps {
	switch (verb) {
		case "done":
			return { ...p, status: "done", closedDay: today };
		case "park":
			return { ...p, status: "parked", nextCheck: null, closedDay: null };
		case "reopen":
			return { ...p, status: "open", closedDay: null, nextCheck: p.nextCheck ?? addDays(today, 7) };
		case "snooze":
			if (p.status === "done")
				throw new Error("a finished loop cannot be snoozed; reopen it first");
			return { ...p, status: "open", nextCheck: until ?? addDays(today, 7) };
	}
}

export function saveLoop(ctx: Ctx, loop: Loop, props: LoopProps): Loop {
	const saved = ctx.onto.upsert<LoopProps>({ type: "loop", key: loop.key, source: SOURCE, props });
	if (props.status !== "open")
		ctx.insights.resolveMissing(`journal.loop-check.${loop.key}.`, new Set());
	return saved;
}

export function openLoops(ctx: Ctx): Loop[] {
	return ctx.onto.list<LoopProps>("loop", {
		where: { "$.status": "open" },
		orderBy: "$.nextCheck",
		desc: false,
	});
}

export function entries(ctx: Ctx, from: string, to: string): Entry[] {
	return ctx.onto
		.list<EntryProps>("journal_entry", { since: { path: "$.day", value: from }, orderBy: "$.at" })
		.filter((e) => e.props.day <= to);
}

// ---------- Notion mirror ----------

export function notionHash(e: EntryProps): string {
	return createHash("sha256")
		.update(JSON.stringify([e.text, e.at, e.mood, e.themes, e.summary]))
		.digest("hex")
		.slice(0, 16);
}

function chunks(text: string, size: number): string[] {
	const out: string[] = [];
	for (const para of text.split(/\n{2,}/)) {
		for (let i = 0; i < para.length; i += size) out.push(para.slice(i, i + size));
	}
	return out.length ? out : [""];
}

/** Notion page properties for an entry: Name (title), Date, Mood, Themes. */
export function notionProperties(e: EntryProps) {
	return {
		Name: { title: [{ text: { content: (e.summary ?? e.text).slice(0, 200) } }] },
		Date: { date: { start: e.at } },
		Mood: { number: e.mood },
		Themes: { multi_select: e.themes.map((t) => ({ name: t.replace(/,/g, " ").slice(0, 100) })) },
	};
}

/** The create-page request body: properties plus the entry text as paragraphs (Notion caps each at 2000 characters and 100 blocks). */
export function notionCreatePayload(e: EntryProps, databaseId: string) {
	return {
		parent: { database_id: databaseId },
		properties: notionProperties(e),
		children: chunks(e.text, 2000)
			.slice(0, 100)
			.map((c) => ({
				object: "block",
				type: "paragraph",
				paragraph: { rich_text: [{ type: "text", text: { content: c } }] },
			})),
	};
}
