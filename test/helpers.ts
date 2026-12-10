import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import { openDb } from "../src/core/db.ts";
import { createKernel, type Kernel } from "../src/core/kernel.ts";
import type { BrainModule } from "../src/core/module.ts";

/** A kernel on an in-memory database and a temp data dir, with the given modules loaded. */
export function testKernel(modules: BrainModule[] = []): Kernel {
	const dir = mkdtempSync(join(tmpdir(), "brain-test-"));
	const cfg: Config = {
		owner: { name: "Test", timezone: "Asia/Singapore", homeCurrency: "USD" },
		paths: { data: dir, inbox: join(dir, "inbox"), archive: join(dir, "archive") },
		server: { port: 0, publicUrl: "https://brain.test" },
		llm: { command: "/bin/false", model: "test", effort: "low", timeoutSeconds: 5, concurrency: 1 },
		notify: {
			quietHours: { start: "22:30", end: "08:30" },
			maxPushesPerDay: 2,
			weeklyDigest: { weekday: 0, time: "10:00" },
		},
		modules: modules.map((m) => m.id),
	};
	return createKernel({ root: dir, cfg, allModules: modules, db: openDb(":memory:") });
}
