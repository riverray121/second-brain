import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { secret } from "../../core/env.ts";
import type { Exec } from "./exec.ts";

/**
 * One turn of the screen assistant: a Hermes profile that drives LINE, WhatsApp, and Safari on the
 * host Mac through computer use. The instruction goes through a file (`--query-file`), so no part of
 * it is ever read by a shell.
 */

/** The assistant's command: `HERMES_ASSISTANT` in .env, e.g. a wrapper that runs `hermes -p <profile>`. */
export function assistantCommand(): string | undefined {
	return command("HERMES_ASSISTANT");
}

function command(name: string): string | undefined {
	const v = secret(name);
	return v?.startsWith("~/") ? join(homedir(), v.slice(2)) : v;
}

export function hermesArgs(queryFile: string, budgetSeconds: number): string[] {
	return [
		"chat",
		"--query-file",
		queryFile,
		"-Q",
		"--run-budget",
		String(budgetSeconds),
		"--source",
		"tool",
	];
}

/** Quiet mode ends with session lines after the answer; they are not part of it. */
export function finalText(stdout: string): string {
	return stdout
		.split("\n")
		.filter((l) => !/^\s*(session[_ ]?id|session:|resume with|to resume)/i.test(l))
		.join("\n")
		.trim();
}

/** Rules every instruction to the screen assistant carries. */
const RULES = `Rules for this task:
- Use Safari for anything on the web. Never use Chrome.
- Never quit LINE or WhatsApp. Quit any other app you opened, and close Safari tabs you opened.
- Do exactly what is asked and nothing else. If you cannot, stop and say why.
- End with a short plain report of what you did.`;

export function withRules(instruction: string): string {
	return `${instruction.trim()}\n\n${RULES}`;
}

/** A turn's place in the Mac's screen queue, and what the queue shows for it. */
export interface ScreenTurn {
	label: string;
	/** Messages to people go ahead of everything else that is not urgent. */
	message: boolean;
}

export type RunHermes = (
	instruction: string,
	budgetSeconds: number,
	turn: ScreenTurn,
) => Promise<string>;

/** How long a turn may wait for other programs to finish with the screen. */
const QUEUE_SECONDS = 2 * 3600;

/**
 * The program and arguments of one turn. With `SCREEN_QUEUE` set (the `screenctl` command), the
 * turn waits for the screen, which other programs on the host use too, and its budget starts once
 * it has it.
 */
export function screenCommand(
	queue: string | undefined,
	assistant: string,
	args: string[],
	turn: ScreenTurn,
): [string, string[]] {
	if (!queue) return [assistant, args];
	const taskClass = turn.message ? "communication" : "spontaneous";
	const place = ["--owner", "second-brain", "--class", taskClass, "--label", turn.label];
	return [queue, ["run", "--gated", ...place, "--", assistant, ...args]];
}

export function hermesRunner(exec: Exec): RunHermes {
	return async (instruction, budgetSeconds, turn) => {
		const dir = mkdtempSync(join(tmpdir(), "brain-hermes-"));
		const file = join(dir, "query.txt");
		writeFileSync(file, withRules(instruction));
		try {
			const queue = command("SCREEN_QUEUE");
			const [program, args] = screenCommand(
				queue,
				requireAssistant(),
				hermesArgs(file, budgetSeconds),
				turn,
			);
			const { stdout } = await exec(program, args, {
				timeoutMs: (budgetSeconds + 120 + (queue ? QUEUE_SECONDS : 0)) * 1000,
			});
			const text = finalText(stdout.toString("utf8"));
			if (!text) throw new Error("the personal profile returned no answer");
			return text;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

function requireAssistant(): string {
	const cmd = assistantCommand();
	if (!cmd) throw new Error("HERMES_ASSISTANT is not set in .env; no screen assistant to run");
	return cmd;
}
