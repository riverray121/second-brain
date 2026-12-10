import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { all } from "./db.ts";
import type { Kernel } from "./kernel.ts";
import { errorMessage, log } from "./log.ts";

const exec = promisify(execFile);

/**
 * Self-repair. A problem (a job failing run after run, or one the owner describes) goes to Claude
 * Code in a fresh git worktree on its own branch. A code fix ships only if `pnpm check` passes on that
 * branch and main has not moved; then the worker restarts on it. A cause outside the code (a dead
 * credential, a site down) comes back as a plain instruction for the owner. Every attempt is an
 * entity `heal:<time>`.
 */

/** One attempt per problem per day, so a fix that does not hold cannot loop. */
const COOLDOWN_MS = 24 * 3_600_000;
const TIMEOUT_MS = 40 * 60_000;

const SYSTEM = `You repair the owner's Second Brain, a TypeScript service, in a git worktree of its repo (your working directory).
Read CLAUDE.md and docs/architecture.md first, then the code and logs that matter. Find the root cause.
- If the cause is in the code: fix it with the smallest change, add or update a test that would have caught it, run \`pnpm check\` until it passes, and commit once with a one-line conventional commit message (no body, no attribution). Then reply with one line: RESOLVED: <what was wrong and what changed>.
- If the cause is outside the code (an expired or missing credential, an external service down, a permission only the owner can grant): change nothing and reply with one line: OWNER: <exactly what the owner must do>.
Never touch .env, data/, or anything outside this worktree. Never push; the system pushes after its own checks.`;

interface HealResult {
	outcome: "fixed" | "owner" | "failed";
	summary: string;
}

async function git(root: string, ...args: string[]): Promise<string> {
	const { stdout } = await exec("git", ["-C", root, ...args], { maxBuffer: 16 * 1024 * 1024 });
	return stdout.trim();
}

/** Runs one repair for a described problem. */
export async function heal(k: Kernel, problem: string, key: string): Promise<HealResult> {
	const { ctx } = k;
	const root = ctx.root;
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const branch = `heal/${stamp}`;
	const dir = join(ctx.cfg.paths.data, "heal", stamp);
	let result: HealResult;
	try {
		if (await git(root, "status", "--porcelain", "--untracked-files=no"))
			throw new Error("the repo has uncommitted changes; repair waits for a clean main");
		const base = await git(root, "rev-parse", "HEAD");
		mkdirSync(join(ctx.cfg.paths.data, "heal"), { recursive: true });
		await git(root, "worktree", "add", "-b", branch, dir, base);
		symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
		const reply = await runClaude(ctx.cfg.llm.command, ctx.cfg.llm.model, dir, problem);
		const commits = await git(dir, "rev-list", "--count", `${base}..HEAD`);
		if (Number(commits) === 0) {
			const owner = /OWNER:\s*(.+)/.exec(reply)?.[1];
			result = owner
				? { outcome: "owner", summary: owner.trim() }
				: { outcome: "failed", summary: lastLine(reply) || "no change and no explanation" };
		} else {
			await exec("pnpm", ["check"], {
				cwd: dir,
				timeout: 15 * 60_000,
				maxBuffer: 16 * 1024 * 1024,
			});
			if ((await git(root, "rev-parse", "HEAD")) !== base)
				throw new Error(`main moved while the fix was written; the fix stays on ${branch}`);
			await git(root, "merge", "--ff-only", branch);
			// The fix is live once merged; a failed push only delays the off-machine copy.
			await git(root, "push", "origin", "main").catch((err) =>
				log.error("pushing a repair failed", { branch, error: errorMessage(err) }),
			);
			result = {
				outcome: "fixed",
				summary:
					/RESOLVED:\s*(.+)/.exec(reply)?.[1]?.trim() ??
					(await git(root, "log", "-1", "--format=%s")),
			};
		}
	} catch (err) {
		result = { outcome: "failed", summary: errorMessage(err).slice(0, 600) };
	}
	if (existsSync(dir)) await git(root, "worktree", "remove", "--force", dir).catch(() => undefined);
	if (result.outcome !== "failed") await git(root, "branch", "-D", branch).catch(() => undefined);

	ctx.onto.upsert({
		type: "heal",
		key: stamp,
		title: key,
		props: {
			problem: problem.slice(0, 4000),
			...result,
			branch: result.outcome === "failed" ? branch : null,
		},
		source: "core",
	});
	ctx.insights.raise({
		key: `core.heal.${stamp}`,
		module: "core",
		level: result.outcome === "fixed" ? "info" : "digest",
		title:
			result.outcome === "fixed"
				? `Repaired: ${key}`
				: result.outcome === "owner"
					? `${key} needs you`
					: `Could not repair ${key}`,
		body: result.summary,
		suggestions: [{ label: "System status", href: "/system" }],
	});
	log.info("heal finished", { key, ...result });
	if (result.outcome === "fixed") restartSoon(root);
	return result;
}

/** Repairs every job that has failed three runs in a row, once a day each. */
export async function healFailingJobs(k: Kernel): Promise<string | undefined> {
	const { ctx } = k;
	const done: string[] = [];
	for (const j of ctx.scheduler.status()) {
		if (!j.enabled || ctx.scheduler.failureStreak(j.id) < 3) continue;
		const last = ctx.kv.get<string | null>(`heal.last.${j.id}`, null);
		if (last && Date.now() - new Date(last).getTime() < COOLDOWN_MS) continue;
		ctx.kv.set(`heal.last.${j.id}`, new Date().toISOString());
		const errors = all<{ started_at: string; error: string }>(
			ctx.db,
			"SELECT started_at, error FROM job_run WHERE job = ? AND status = 'failed' ORDER BY id DESC LIMIT 5",
			j.id,
		);
		const problem = `The scheduled job \`${j.id}\` failed its last runs:\n${errors
			.map((e) => `- ${e.started_at}: ${e.error}`)
			.join(
				"\n",
			)}\n\nThe worker log is data/logs/worker.log in the main repo at ${ctx.root} (read it there; it is not in the worktree).`;
		const r = await heal(k, problem, j.id);
		done.push(`${j.id}: ${r.outcome}`);
		// A fix restarts the worker; nothing after it would run.
		if (r.outcome === "fixed") break;
	}
	return done.length ? done.join("; ") : undefined;
}

async function runClaude(
	command: string,
	model: string,
	cwd: string,
	problem: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			command,
			[
				"-p",
				"--model",
				model,
				"--output-format",
				"text",
				"--dangerously-skip-permissions",
				"--append-system-prompt",
				SYSTEM,
			],
			{ cwd, stdio: ["pipe", "pipe", "pipe"] },
		);
		let out = "";
		let err = "";
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			reject(new Error(`repair timed out after ${TIMEOUT_MS / 60_000} minutes`));
		}, TIMEOUT_MS);
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(out);
			else reject(new Error(`claude exited ${code}: ${(err || out).slice(-600)}`));
		});
		child.stdin.end(problem);
	});
}

function lastLine(s: string): string {
	return s.trim().split("\n").at(-1)?.slice(0, 600) ?? "";
}

/** Restarts the worker on the merged code, from a process that outlives this one. */
function restartSoon(root: string): void {
	spawn("/bin/sh", ["-c", `sleep 3; "${root}/scripts/restart.sh"`], {
		detached: true,
		stdio: "ignore",
	}).unref();
}
