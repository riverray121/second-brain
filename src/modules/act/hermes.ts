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
	const v = secret("HERMES_ASSISTANT");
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

export type RunHermes = (instruction: string, budgetSeconds: number) => Promise<string>;

export function hermesRunner(exec: Exec): RunHermes {
	return async (instruction, budgetSeconds) => {
		const dir = mkdtempSync(join(tmpdir(), "brain-hermes-"));
		const file = join(dir, "query.txt");
		writeFileSync(file, withRules(instruction));
		try {
			const { stdout } = await exec(requireAssistant(), hermesArgs(file, budgetSeconds), {
				timeoutMs: (budgetSeconds + 120) * 1000,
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
