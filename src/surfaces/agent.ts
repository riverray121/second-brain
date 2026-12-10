import { all, type Db, json, one, run } from "../core/db.ts";
import type { Kernel } from "../core/kernel.ts";
import { errorMessage, log } from "../core/log.ts";
import { nowIso } from "../core/time.ts";
import { MCP_INSTRUCTIONS } from "./mcp/server.ts";

/**
 * The capture box: anything the owner types or attaches in the app becomes one agent turn with the
 * system's own MCP tools. The agent decides whether it is something to store, a question, or an
 * action. Turns are kept in `conversation` so every surface shows the same thread.
 */

export interface Turn {
	id: number;
	role: "owner" | "brain";
	text: string;
	status: "done" | "thinking" | "failed";
	attachments: { id: string; filename: string }[];
	createdAt: string;
}

interface TurnRow {
	id: number;
	role: Turn["role"];
	text: string;
	status: Turn["status"];
	attachments: string | null;
	created_at: string;
}

const toTurn = (r: TurnRow): Turn => ({
	id: r.id,
	role: r.role,
	text: r.text,
	status: r.status,
	attachments: json(r.attachments, []),
	createdAt: r.created_at,
});

export function recentTurns(db: Db, limit = 20): Turn[] {
	return all<TurnRow>(db, "SELECT * FROM conversation ORDER BY id DESC LIMIT ?", limit)
		.map(toTurn)
		.reverse();
}

export function turn(db: Db, id: number): Turn | undefined {
	const r = one<TurnRow>(db, "SELECT * FROM conversation WHERE id = ?", id);
	return r ? toTurn(r) : undefined;
}

const SYSTEM = `You are the owner's Second Brain, answering inside its app. The owner offloads things to you so they can stop thinking about them.
${MCP_INSTRUCTIONS}

How to handle a message:
- Something to keep (a meal, a feeling, a worry, a document, a number, a fact about them): store it with the right tool, then confirm in one short line what you stored and anything worth knowing about it (e.g. a meal's calories and protein).
- A worry or a to-do: store it as a journal entry (the journal module tracks open loops) and say what, if anything, they need to do and when. If nothing, say so plainly so they can let it go.
- A question: answer from their data with numbers and dates. If the data is missing, say exactly what would fill the gap.
- A request to do something: find the action with \`action_catalog\` and \`propose_action\`. Say what will happen and whether it waits for their approval.
Attached files are already stored and read: their document ids are given. Use \`document\` to see what was extracted.
Write plain, short markdown. No preamble, no filler, no metaphors. Never give a diagnosis; for health concerns, state the data and when to see a doctor.`;

/** Records the owner's message and starts the agent turn. Returns the reply turn, still thinking. */
export function startTurn(
	k: Kernel,
	text: string,
	attachments: { id: string; filename: string }[],
	origin: string,
): { owner: Turn; reply: Turn } {
	const now = nowIso();
	const ownerId = run(
		k.ctx.db,
		"INSERT INTO conversation (role, text, status, origin, attachments, created_at, updated_at) VALUES ('owner', ?, 'done', ?, ?, ?, ?)",
		text,
		origin,
		JSON.stringify(attachments),
		now,
		now,
	).id;
	const replyId = run(
		k.ctx.db,
		"INSERT INTO conversation (role, text, status, origin, created_at, updated_at) VALUES ('brain', '', 'thinking', ?, ?, ?)",
		origin,
		now,
		now,
	).id;
	void answer(k, replyId, text, attachments);
	return { owner: turn(k.ctx.db, ownerId) as Turn, reply: turn(k.ctx.db, replyId) as Turn };
}

async function answer(
	k: Kernel,
	replyId: number,
	text: string,
	attachments: { id: string; filename: string }[],
): Promise<void> {
	const { ctx, intake } = k;
	let reply: string;
	let status: Turn["status"] = "done";
	try {
		// Attached files are read before the turn, so the agent sees what they turned out to be.
		if (attachments.length) await intake.drain();
		const history = recentTurns(ctx.db, 12)
			.filter((t) => t.id < replyId - 1 && t.status === "done")
			.map((t) => `${t.role === "owner" ? "Owner" : "You"}: ${t.text}`)
			.join("\n\n");
		const files = attachments.map((a) => {
			const d = ctx.vault.get(a.id);
			return `- ${a.id} ${a.filename}: ${d?.kind ?? "unread"}; ${d?.summary ?? d?.error ?? ""}`;
		});
		reply = await ctx.llm.agent({
			name: "capture",
			system: SYSTEM,
			prompt: [
				`Today is ${ctx.today()} (${ctx.cfg.owner.timezone}).`,
				history ? `Earlier in this thread:\n${history}` : null,
				files.length ? `Attached (already stored):\n${files.join("\n")}` : null,
				`Owner: ${text || "(no text, only the attachments)"}`,
			]
				.filter(Boolean)
				.join("\n\n"),
		});
	} catch (err) {
		log.error("capture turn failed", { error: errorMessage(err) });
		reply = `I could not finish that: ${errorMessage(err)}`;
		status = "failed";
	}
	run(
		ctx.db,
		"UPDATE conversation SET text = ?, status = ?, updated_at = ? WHERE id = ?",
		reply,
		status,
		nowIso(),
		replyId,
	);
}
