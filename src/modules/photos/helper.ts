import { execFile } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

/**
 * The photo library through `helper.swift`: PhotoKit to list and export, Vision to classify, all on
 * this Mac and without the Photos app, so nothing ever appears on the shared screen. The helper is
 * compiled once into the data cache and again whenever its source changes.
 */

const exec = promisify(execFile);
const SOURCE = join(import.meta.dirname, "helper.swift");

export async function helperPath(dataDir: string): Promise<string> {
	const dir = join(dataDir, "cache", "bin");
	const bin = join(dir, "photos-helper");
	if (existsSync(bin) && statSync(bin).mtimeMs >= statSync(SOURCE).mtimeMs) return bin;
	mkdirSync(dir, { recursive: true });
	await exec("swiftc", ["-O", SOURCE, "-o", bin], { timeout: 600_000 });
	return bin;
}

export const Asset = z.object({
	id: z.string(),
	/** Unix seconds. */
	taken: z.number(),
	filename: z.string(),
	screenshot: z.boolean(),
	video: z.boolean(),
});
export type Asset = z.infer<typeof Asset>;

// Swift's encoder leaves out nil fields, so absent and null mean the same.
const Exported = z.object({
	id: z.string(),
	path: z.string().nullish(),
	error: z.string().nullish(),
});

export const Classified = z.object({
	path: z.string(),
	labels: z.array(z.object({ id: z.string(), confidence: z.number() })),
	textChars: z.number(),
	error: z.string().nullish(),
});
export type Classified = z.infer<typeof Classified>;

function lines<T extends z.ZodType>(stdout: string, schema: T): z.infer<T>[] {
	return stdout
		.split("\n")
		.filter(Boolean)
		.map((l) => schema.parse(JSON.parse(l)));
}

async function call(bin: string, args: string[], timeoutMs: number): Promise<string> {
	try {
		const { stdout } = await exec(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
		return stdout;
	} catch (err) {
		const e = err as { stderr?: string; message: string };
		throw new Error(`photos helper ${args[0]} failed: ${(e.stderr || e.message).trim()}`);
	}
}

export interface Library {
	/** Assets created after `since` (unix seconds), oldest first, at most `max`. */
	recent: (since: number, max: number) => Promise<Asset[]>;
	/** Exports assets as JPEGs into `dir`: each asset's file, or why it could not be exported. */
	export: (
		dir: string,
		ids: string[],
	) => Promise<Map<string, { path: string } | { error: string }>>;
	classify: (paths: string[]) => Promise<Classified[]>;
}

export function photoKit(dataDir: string): Library {
	return {
		recent: async (since, max) =>
			lines(
				await call(
					await helperPath(dataDir),
					["recent", String(Math.floor(since)), String(max)],
					60_000,
				),
				Asset,
			),
		export: async (dir, ids) => {
			const out = new Map<string, { path: string } | { error: string }>();
			if (ids.length === 0) return out;
			// Originals that live only in iCloud download first, so allow a few minutes.
			for (const e of lines(
				await call(await helperPath(dataDir), ["export", dir, ...ids], 900_000),
				Exported,
			)) {
				out.set(e.id, e.path ? { path: e.path } : { error: e.error ?? "unknown error" });
			}
			return out;
		},
		classify: async (paths) =>
			paths.length
				? lines(await call(await helperPath(dataDir), ["classify", ...paths], 300_000), Classified)
				: [],
	};
}
