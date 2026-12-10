import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { secret } from "./env.ts";
import { healFailingJobs } from "./heal.ts";
import type { Insight } from "./insights.ts";
import type { Kernel } from "./kernel.ts";
import { errorMessage, log } from "./log.ts";
import { crossDomainPatterns } from "./patterns.ts";
import type { Job } from "./scheduler.ts";
import { addDays, inWindow, localParts } from "./time.ts";

const exec = promisify(execFile);

/** The system's own upkeep: intake, delivery, health of every job, the weekly digest, backups. */
export function coreJobs(k: Kernel): Job[] {
	const { ctx, intake } = k;
	return [
		{ id: "core.inbox", schedule: { every: 1 }, run: () => intake.scanInbox() },
		{
			id: "core.intake",
			schedule: { every: 5 },
			run: async () => {
				const unlocked = intake.retryLocked();
				const n = await intake.drain();
				return n || unlocked
					? `read ${n} document(s); ${unlocked} unlocked for another try`
					: undefined;
			},
		},
		{
			id: "core.actions",
			schedule: { every: 1 },
			run: async () => {
				await ctx.actions.drain();
				return undefined;
			},
		},
		{ id: "core.deliver", schedule: { every: 10 }, run: () => deliver(k) },
		{ id: "core.watchdog", schedule: { every: 30 }, run: async () => watchdog(k) },
		{ id: "core.repair", schedule: { every: 30 }, run: () => healFailingJobs(k) },
		{
			id: "core.digest",
			schedule: {
				at: ctx.cfg.notify.weeklyDigest.time,
				weekday: ctx.cfg.notify.weeklyDigest.weekday,
			},
			run: () => weeklyDigest(k),
		},
		{ id: "core.backup", schedule: { at: "04:00" }, run: () => backup(k) },
		{
			id: "core.patterns",
			schedule: { at: "10:00", monthDay: 2 },
			run: () => crossDomainPatterns(k),
		},
	];
}

/** Pushes urgent findings, at most `maxPushesPerDay`, never in quiet hours. */
async function deliver(k: Kernel): Promise<string | undefined> {
	const { ctx } = k;
	const pending = ctx.insights.undeliveredUrgent();
	if (pending.length === 0) return undefined;
	const now = new Date();
	const { quietHours, maxPushesPerDay } = ctx.cfg.notify;
	if (inWindow(localParts(now, ctx.cfg.owner.timezone), quietHours.start, quietHours.end))
		return undefined;
	const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
	const budget = maxPushesPerDay - ctx.notify.countSince(since);
	if (budget <= 0) return undefined;
	// One push can carry every pending finding, so any budget left sends all of them.
	const batch = pending;
	const push =
		batch.length === 1
			? {
					title: (batch[0] as Insight).title,
					body: (batch[0] as Insight).body,
					url: ctx.url(`/insights/${(batch[0] as Insight).id}`),
				}
			: {
					title: `${batch.length} things need you`,
					body: batch.map((i) => `• ${i.title}`).join("\n"),
					url: ctx.url("/"),
				};
	if ((await ctx.notify.push(push)) > 0) ctx.insights.markDelivered(batch.map((i) => i.id));
	return `pushed ${batch.length} finding(s)`;
}

/** A job failing three runs in a row becomes a finding; it resolves when the job recovers. */
function watchdog(k: Kernel): string | undefined {
	const { ctx } = k;
	const failing: string[] = [];
	for (const j of ctx.scheduler.status()) {
		const key = `core.job-failing.${j.id}`;
		if (!j.enabled) continue;
		const streak = ctx.scheduler.failureStreak(j.id);
		if (streak >= 3) {
			failing.push(j.id);
			ctx.insights.raise({
				key,
				module: "core",
				level: "digest",
				title: `${j.id} keeps failing`,
				body: `It failed ${streak} runs in a row. Last error: ${j.lastError ?? "unknown"}`,
				suggestions: [{ label: "Open system status", href: "/system" }],
			});
		} else {
			ctx.insights.resolve(key);
		}
	}
	return failing.length ? `failing: ${failing.join(", ")}` : undefined;
}

const Digest = z.object({
	headline: z.string().describe("One sentence: how the week went, plainly"),
	items: z
		.array(z.object({ area: z.string(), text: z.string() }))
		.max(5)
		.describe("At most five things worth the owner's attention, most important first"),
});

async function weeklyDigest(k: Kernel): Promise<string> {
	const { ctx } = k;
	const briefs: string[] = [];
	for (const m of k.modules) {
		if (!m.brief) continue;
		try {
			briefs.push(`## ${m.title}\n${await m.brief(ctx)}`);
		} catch (err) {
			briefs.push(`## ${m.title}\n(brief failed: ${errorMessage(err)})`);
		}
	}
	const open = ctx.insights.list({ status: ["open", "seen"] }).filter((i) => i.level !== "info");
	const out = await ctx.llm.json({
		name: "weekly-digest",
		system: `You write a weekly note to one person about their own life, from the system that tracks it.
Only what is worth their attention: changes, risks, wins, and one concrete next step where it helps. No filler, no praise, no metaphors.
Each item is one or two plain sentences with the number that matters. Skip any area with nothing worth saying.`,
		prompt: `Today: ${ctx.today()}\n\n${briefs.join("\n\n")}\n\n## Open findings\n${
			open.map((i) => `- [${i.module}] ${i.title}: ${i.body}`).join("\n") || "none"
		}`,
		schema: Digest,
	});
	const day = ctx.today();
	ctx.onto.upsert({
		type: "digest",
		key: day,
		title: `Week of ${addDays(day, -6)}`,
		props: { ...out, day },
		source: "core",
	});
	await ctx.notify.push({
		title: "Your week",
		body: `${out.headline}\n${out.items.map((i) => `• ${i.text}`).join("\n")}`,
		url: ctx.url(`/digest/${day}`),
	});
	return `digest with ${out.items.length} item(s)`;
}

/** Daily SQLite snapshot (kept 14) and, when BACKUP_TARGET is set, an rsync of data/ there. */
async function backup(k: Kernel): Promise<string> {
	const { ctx } = k;
	const dir = join(ctx.cfg.paths.data, "backups");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `brain-${ctx.today()}.sqlite`);
	rmSync(file, { force: true });
	ctx.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
	const old = readdirSync(dir)
		.filter((f) => /^brain-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f))
		.sort()
		.slice(0, -14);
	for (const f of old) rmSync(join(dir, f));
	const target = secret("BACKUP_TARGET");
	if (!target) return `snapshot ${file}`;
	try {
		await exec(
			"rsync",
			[
				"-a",
				"--delete",
				"--exclude",
				"brain.sqlite*",
				"--exclude",
				"transcripts/",
				"--exclude",
				"cache/",
				"-e",
				"ssh -o BatchMode=yes -o ConnectTimeout=10",
				`${ctx.cfg.paths.data}/`,
				target,
			],
			{ timeout: 3_600_000 },
		);
	} catch (err) {
		log.error("off-site backup failed", { error: errorMessage(err) });
		throw err;
	}
	return `snapshot ${file}, copied to ${target}`;
}

/**
 * Pushes for actions: one when an action waits for approval, one when an action the owner approved
 * finishes, and one for any failure. Routine actions that ran on their own stay quiet.
 */
export function actionPushes(k: Kernel): void {
	const { ctx } = k;
	ctx.actions.onChange = (a) => {
		const approvalAdapter = ctx.actions.adapter(a.adapter)?.needsApproval(a.params) ?? true;
		const push =
			a.status === "proposed"
				? { title: "Needs your OK", body: a.title, url: ctx.url("/actions") }
				: a.status === "failed"
					? { title: `Failed: ${a.title}`, body: a.error ?? "", url: ctx.url("/actions") }
					: a.status === "done" && approvalAdapter
						? { title: `Done: ${a.title}`, body: a.result?.summary ?? "", url: ctx.url("/actions") }
						: null;
		if (!push) return;
		ctx.notify
			.push({ ...push, body: push.body.slice(0, 300) })
			.catch((err) => log.error("action push failed", { id: a.id, error: errorMessage(err) }));
	};
}
