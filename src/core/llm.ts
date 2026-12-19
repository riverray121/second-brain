import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Config } from "./config.ts";
import { secret } from "./env.ts";
import { errorMessage, log } from "./log.ts";

/**
 * All judgment runs through the local `claude` CLI on the owner's subscription: structured calls
 * with a JSON schema, and agent turns that use the system's own MCP tools. One place to change model,
 * effort, or provider.
 */

export class LlmError extends Error {}

export interface JsonRequest<T extends z.ZodType> {
	/** Short name for logs and transcripts, e.g. `classify-document`. */
	name: string;
	system: string;
	prompt: string;
	schema: T;
	/** Files the model must look at (images, PDFs). Their folders are opened to the Read tool. */
	files?: string[];
	/** Extra built-in tools, such as WebSearch. */
	tools?: string[];
	effort?: Config["llm"]["effort"];
}

export interface AgentRequest {
	name: string;
	system: string;
	prompt: string;
	files?: string[];
	effort?: Config["llm"]["effort"];
}

const Envelope = z.object({
	is_error: z.boolean(),
	result: z.string().optional(),
	structured_output: z.unknown().optional(),
});

function jsonSchema(schema: z.ZodType): string {
	const { $schema: _, ...rest } = z.toJSONSchema(schema, { io: "input" });
	return JSON.stringify(rest);
}

export function isUsageLimit(err: unknown): boolean {
	return /usage limit|hit your (\w+ )?limit|limit reached|limit will reset/i.test(
		errorMessage(err),
	);
}

export class Llm {
	private running = 0;
	private waiting: (() => void)[] = [];

	readonly cfg: Config["llm"];
	readonly transcriptDir: string;
	/** Returns the MCP config JSON that gives agent turns the system's own tools. */
	readonly mcpConfig: () => string;

	constructor(cfg: Config["llm"], transcriptDir: string, mcpConfig: () => string) {
		this.cfg = cfg;
		this.transcriptDir = transcriptDir;
		this.mcpConfig = mcpConfig;
		mkdirSync(transcriptDir, { recursive: true });
	}

	async json<T extends z.ZodType>(req: JsonRequest<T>): Promise<z.infer<T>> {
		const tools = [...(req.files?.length ? ["Read"] : []), ...(req.tools ?? [])];
		const args = [
			"-p",
			"--model",
			this.cfg.model,
			"--effort",
			req.effort ?? this.cfg.effort,
			"--output-format",
			"json",
			"--tools",
			tools.join(","),
			...(tools.length ? ["--allowedTools", ...tools] : []),
			...addDirs(req.files),
			"--strict-mcp-config",
			"--disable-slash-commands",
			"--setting-sources",
			"",
			"--system-prompt",
			req.system,
			"--json-schema",
			jsonSchema(req.schema),
		];
		let lastErr: unknown;
		for (let attempt = 1; attempt <= 2; attempt++) {
			try {
				const env = await this.call(req.name, args, withFiles(req.prompt, req.files));
				const out = req.schema.safeParse(env.structured_output);
				if (!out.success)
					throw new LlmError(`${req.name}: output invalid: ${z.prettifyError(out.error)}`);
				return out.data;
			} catch (err) {
				if (isUsageLimit(err)) throw err;
				lastErr = err;
				log.warn("llm call failed", { name: req.name, attempt, error: errorMessage(err) });
			}
		}
		throw lastErr;
	}

	/** One agent turn with the system's MCP tools. Returns the final text. */
	async agent(req: AgentRequest): Promise<string> {
		const args = [
			"-p",
			"--model",
			this.cfg.model,
			"--effort",
			req.effort ?? this.cfg.effort,
			"--output-format",
			"json",
			"--mcp-config",
			this.mcpConfig(),
			"--strict-mcp-config",
			"--tools",
			"Read,WebSearch,WebFetch",
			"--allowedTools",
			"mcp__brain",
			"Read",
			"WebSearch",
			"WebFetch",
			...addDirs(req.files),
			"--disable-slash-commands",
			"--setting-sources",
			"",
			"--system-prompt",
			req.system,
		];
		const env = await this.call(req.name, args, withFiles(req.prompt, req.files));
		return env.result ?? "";
	}

	private async call(
		name: string,
		args: string[],
		prompt: string,
	): Promise<z.infer<typeof Envelope>> {
		await this.acquire();
		const started = Date.now();
		let stdout = "";
		let stderr = "";
		try {
			const code = await new Promise<number>((resolve, reject) => {
				// A setup-token in .env keeps unattended calls working after the desktop sign-in expires.
				const token = secret("CLAUDE_CODE_OAUTH_TOKEN");
				const child = spawn(this.cfg.command, args, {
					stdio: ["pipe", "pipe", "pipe"],
					env: token ? { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token } : process.env,
				});
				const timer = setTimeout(() => {
					child.kill("SIGTERM");
					reject(new LlmError(`${name}: timed out after ${this.cfg.timeoutSeconds}s`));
				}, this.cfg.timeoutSeconds * 1000);
				child.stdout.on("data", (d) => {
					stdout += d;
				});
				child.stderr.on("data", (d) => {
					stderr += d;
				});
				child.on("error", (err) => {
					clearTimeout(timer);
					reject(err);
				});
				child.on("close", (c) => {
					clearTimeout(timer);
					resolve(c ?? -1);
				});
				child.stdin.end(prompt);
			});
			const parsed = Envelope.safeParse(safeJson(stdout));
			if (code !== 0 || !parsed.success || parsed.data.is_error) {
				const why = parsed.success ? parsed.data.result : (stderr || stdout).slice(0, 600);
				throw new LlmError(`${name}: claude exited ${code}: ${why ?? ""}`);
			}
			return parsed.data;
		} finally {
			this.release();
			const file = join(
				this.transcriptDir,
				`${new Date().toISOString().replace(/[:.]/g, "-")}-${name}.json`,
			);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(
				file,
				JSON.stringify({ name, ms: Date.now() - started, prompt, stdout, stderr }, null, 1),
			);
		}
	}

	private async acquire(): Promise<void> {
		if (this.running < this.cfg.concurrency) {
			this.running++;
			return;
		}
		await new Promise<void>((resolve) => this.waiting.push(resolve));
		this.running++;
	}

	private release(): void {
		this.running--;
		this.waiting.shift()?.();
	}
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function addDirs(files: string[] | undefined): string[] {
	const dirs = [...new Set((files ?? []).map((f) => dirname(f)))];
	return dirs.flatMap((d) => ["--add-dir", d]);
}

function withFiles(prompt: string, files: string[] | undefined): string {
	if (!files?.length) return prompt;
	return `${prompt}\n\nFiles (open each with the Read tool before answering):\n${files.map((f) => `- ${f}`).join("\n")}`;
}
