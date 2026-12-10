import { execFile } from "node:child_process";

/** Runs a program without a shell. Injected everywhere so tests never touch a device or Hermes. */
export type Exec = (
	cmd: string,
	args: string[],
	opts?: { timeoutMs?: number },
) => Promise<{ stdout: Buffer; stderr: string }>;

export const realExec: Exec = (cmd, args, opts = {}) =>
	new Promise((resolve, reject) => {
		execFile(
			cmd,
			args,
			{ encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs ?? 120_000 },
			(err, stdout, stderr) => {
				const errText = stderr.toString("utf8");
				if (err) {
					reject(
						new Error(
							`${cmd} ${args.slice(0, 3).join(" ")}: ${errText.trim() || stdout.toString("utf8").trim() || err.message}`,
						),
					);
					return;
				}
				resolve({ stdout, stderr: errText });
			},
		);
	});
