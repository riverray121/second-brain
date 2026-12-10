import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const expand = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const Path = z.string().transform(expand);
const HHMM = z.string().regex(/^\d{2}:\d{2}$/);

export const Config = z.object({
	owner: z.object({
		name: z.string(),
		timezone: z.string(),
		homeCurrency: z.string().length(3),
	}),
	paths: z.object({
		data: Path,
		inbox: Path,
		archive: Path,
	}),
	server: z.object({
		port: z.number().int(),
		publicUrl: z.string().url(),
	}),
	llm: z.object({
		command: Path,
		model: z.string(),
		effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
		timeoutSeconds: z.number().int().positive(),
		concurrency: z.number().int().positive(),
	}),
	notify: z.object({
		quietHours: z.object({ start: HHMM, end: HHMM }),
		maxPushesPerDay: z.number().int().nonnegative(),
		weeklyDigest: z.object({ weekday: z.number().int().min(0).max(6), time: HHMM }),
	}),
	/** Module ids to load. A module left out keeps its data; it only stops running. */
	modules: z.array(z.string()),
});
export type Config = z.infer<typeof Config>;

export function loadConfig(root: string): Config {
	const file = resolve(root, "config/brain.yaml");
	if (!existsSync(file))
		throw new Error(`${file} is missing; copy config/brain.example.yaml and fill it in`);
	const parsed = Config.safeParse(parse(readFileSync(file, "utf8")));
	if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
	const cfg = parsed.data;
	cfg.paths.data = resolve(root, cfg.paths.data);
	return cfg;
}
