import { execFile } from "node:child_process";

/** Runs a program without a shell. Injected everywhere so tests never touch a device or Hermes. */
export type Exec = (
	cmd: string,
	args: string[],
	opts?: { timeoutMs?: number },
) => Promise<{ stdout: Buffer; stderr: string }>;

export const realExec: Exec = (cmd, args, opts = {}) =>
	new Promise((resolve, reject) => {
		const timeoutMs = opts.timeoutMs ?? 120_000;
		execFile(
			cmd,
			args,
			{ encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs },
			(err, stdout, stderr) => {
				const errText = stderr.toString("utf8");
				if (err) {
					reject(new Error(execFailure(cmd, err, errText, stdout.toString("utf8"), timeoutMs)));
					return;
				}
				resolve({ stdout, stderr: errText });
			},
		);
	});

/**
 * Why a program failed, in one short line. Arguments are left out: they can be whole scripts or
 * message text, which would bury the reason.
 */
export function execFailure(
	cmd: string,
	err: { killed?: boolean; signal?: NodeJS.Signals | null; code?: number | string | null },
	stderr: string,
	stdout: string,
	timeoutMs: number,
): string {
	const name = cmd.split("/").pop() ?? cmd;
	if (err.killed && err.signal)
		return `${name} timed out after ${Math.round(timeoutMs / 1000)}s with no answer`;
	const reason = stderr.trim() || stdout.trim() || `exit code ${err.code ?? "unknown"}`;
	return `${name} failed: ${reason.slice(0, 600)}`;
}
