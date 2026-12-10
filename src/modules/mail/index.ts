import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { BrainModule } from "../../core/module.ts";
import { tool } from "../../core/tool.ts";
import { attachment, gmailReady, message, searchMessages } from "./gmail.ts";

/**
 * Mail: pulls the attachments worth keeping (statements, receipts, bills, tax forms, lab results,
 * policies) out of Gmail into the vault, where intake files them like any other document. Read-only.
 */

const SOURCE = "mail.gmail";

/** What is worth keeping: documents about money, tax, health, and obligations, in English or Chinese. */
export const QUERY = [
	"has:attachment",
	"-in:sent -in:drafts -category:promotions -category:social",
	// Recruiting mail (postings, application receipts, NDAs) is not personal paperwork.
	"-from:greenhouse-mail.io -from:ashbyhq.com -from:lever.co -from:docusign.net -from:docusign.com",
	'-subject:(application OR applying OR role OR roles OR interview OR "case study" OR NDA OR recruiting OR position)',
	"(filename:pdf OR filename:csv OR filename:ofx OR filename:qfx OR filename:xlsx OR filename:jpg OR filename:png OR filename:heic)",
	'(statement OR receipt OR invoice OR bill OR "tax" OR 1099 OR W-2 OR 1098 OR lab OR result OR report OR policy OR insurance OR lease OR contract OR warranty OR prescription OR 對帳單 OR 帳單 OR 收據 OR 發票 OR 報告 OR 扣繳 OR 保單 OR 保險)',
].join(" ");

const KEEP_EXT = new Set([
	".pdf",
	".csv",
	".ofx",
	".qfx",
	".xlsx",
	".jpg",
	".jpeg",
	".png",
	".heic",
]);
/** Logos and signature images are small; real scans and statements are not. */
const MIN_IMAGE_BYTES = 40_000;
const MAX_BYTES = 30 * 1024 * 1024;

export function worthKeeping(a: { filename: string; size: number }): boolean {
	const ext = extname(a.filename).toLowerCase();
	if (!KEEP_EXT.has(ext) || a.size > MAX_BYTES) return false;
	if ([".jpg", ".jpeg", ".png", ".heic"].includes(ext) && a.size < MIN_IMAGE_BYTES) return false;
	return true;
}

/** Files one message's worthwhile attachments and records the message. Returns the documents filed. */
async function fileMessage(ctx: Ctx, id: string): Promise<string[]> {
	const dir = join(ctx.cfg.paths.data, "cache", "mail");
	mkdirSync(dir, { recursive: true });
	const m = await message(id);
	const keep = m.attachments.filter(worthKeeping);
	const filed: string[] = [];
	for (const a of keep) {
		const path = join(dir, `${id}-${a.filename.replace(/[^\w.\u4e00-\u9fff-]+/g, "_")}`);
		writeFileSync(path, await attachment(id, a.attachmentId));
		const doc = ctx.ingest(path, {
			origin: "gmail",
			filename: a.filename,
			note: `Email attachment from ${m.from}, subject "${m.subject}", received ${m.date.slice(0, 10)}`,
		});
		filed.push(`${doc.id} ${a.filename}`);
	}
	ctx.raw.put(SOURCE, "message", id, {
		from: m.from,
		subject: m.subject,
		date: m.date,
		kept: keep.map((a) => a.filename),
	});
	return filed;
}

/**
 * Takes new matching messages. The first run looks back `backfillDays`; later runs look back a week,
 * and messages already taken are skipped by their raw record.
 */
export async function syncGmail(
	ctx: Ctx,
	opts: { backfillDays: number; max: number },
): Promise<string> {
	const first = ctx.kv.get<string | null>("mail.lastSync", null) === null;
	const ids = await searchMessages(
		`${QUERY} newer_than:${first ? opts.backfillDays : 7}d`,
		opts.max,
	);
	let files = 0;
	let messages = 0;
	for (const id of ids) {
		if (ctx.db.prepare("SELECT 1 FROM raw WHERE source = ? AND external_id = ?").get(SOURCE, id))
			continue;
		files += (await fileMessage(ctx, id)).length;
		messages++;
	}
	ctx.kv.set("mail.lastSync", new Date().toISOString());
	return `${messages} new message(s), ${files} attachment(s) filed`;
}

export const mailModule: BrainModule = {
	id: "mail",
	title: "Mail",
	description:
		"Files statements, receipts, bills, tax forms, and lab results that arrive in Gmail.",
	icon: "file",
	jobs: (ctx) => [
		{
			id: "mail.gmail",
			schedule: { every: 30 },
			enabled: gmailReady,
			run: () => syncGmail(ctx, { backfillDays: 400, max: 150 }),
		},
	],
	tools: (server, ctx) => {
		tool(
			server,
			"mail_sync",
			"Checks Gmail now for new statements, receipts, bills, tax forms, and lab results, and files their attachments.",
			{},
			() => syncGmail(ctx, { backfillDays: 400, max: 300 }),
		);
		tool(
			server,
			"mail_import",
			"Files the attachments of Gmail messages matching a Gmail search query, e.g. 'from:mybank.com newer_than:2y'. Use when the owner asks to pull specific documents from email.",
			{ query: z.string(), max: z.number().int().max(200).optional() },
			async ({ query, max }) => {
				if (!gmailReady()) throw new Error("Gmail is not connected");
				const ids = await searchMessages(`has:attachment ${query}`, max ?? 50);
				const filed: string[] = [];
				for (const id of ids) filed.push(...(await fileMessage(ctx, id)));
				return { messages: ids.length, filed };
			},
		);
	},
	connections: () => [
		{
			id: "gmail",
			label: "Gmail",
			status: gmailReady() ? "connected" : "available",
			detail: gmailReady()
				? "Every 30 minutes, attachments that look like statements, receipts, bills, tax forms, lab results, or policies are filed. Read-only."
				: "Statements, receipts, and tax forms that arrive by email would be filed on their own.",
			steps: [
				"Put `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, and `GMAIL_REFRESH_TOKEN` (a grant with the gmail.readonly scope) in `.env`.",
			],
		},
	],
	brief: async (ctx) => {
		const last = ctx.kv.get<string | null>("mail.lastSync", null);
		return gmailReady()
			? `Gmail connected; last checked ${last ?? "never"}.`
			: "Gmail not connected.";
	},
};
