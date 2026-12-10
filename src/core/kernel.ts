import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Actions } from "./actions.ts";
import type { Config } from "./config.ts";
import { type Ctx, Kv, todayIn } from "./context.ts";
import { type Db, migrate, openDb } from "./db.ts";
import { secret } from "./env.ts";
import { Insights } from "./insights.ts";
import { Intake } from "./intake.ts";
import { Llm } from "./llm.ts";
import { log } from "./log.ts";
import type { BrainModule } from "./module.ts";
import { Notifier } from "./notify.ts";
import { Ontology } from "./ontology.ts";
import { RawStore } from "./raw.ts";
import { Scheduler } from "./scheduler.ts";
import { coreMigrations } from "./schema.ts";
import { Vault } from "./vault.ts";

/** The running system: context, loaded modules, and the intake pipeline. */
export interface Kernel {
	ctx: Ctx;
	intake: Intake;
	modules: BrainModule[];
}

/**
 * Builds the system from config and a module list. Works the same in tests (a temp data dir, no
 * scheduler start) and in the worker.
 */
export function createKernel(opts: {
	root: string;
	cfg: Config;
	allModules: BrainModule[];
	db?: Db;
}): Kernel {
	const { root, cfg } = opts;
	mkdirSync(join(cfg.paths.data, "cache"), { recursive: true });
	const db = opts.db ?? openDb(join(cfg.paths.data, "brain.sqlite"));
	const modules = cfg.modules.map((id) => {
		const m = opts.allModules.find((x) => x.id === id);
		if (!m) throw new Error(`config lists module ${id}, which does not exist`);
		return m;
	});
	const applied = migrate(db, [...coreMigrations, ...modules.flatMap((m) => m.migrations ?? [])]);
	if (applied.length) log.info("migrations applied", { applied });

	const tz = cfg.owner.timezone;
	const ctx: Ctx = {
		root,
		cfg,
		db,
		onto: new Ontology(db, tz),
		raw: new RawStore(db),
		vault: new Vault(db, cfg.paths.data),
		llm: new Llm(cfg.llm, join(cfg.paths.data, "transcripts"), () =>
			JSON.stringify({
				mcpServers: {
					brain: {
						type: "http",
						url: `http://127.0.0.1:${cfg.server.port}/mcp`,
						headers: { authorization: `Bearer ${secret("BRAIN_TOKEN") ?? ""}` },
					},
				},
			}),
		),
		insights: new Insights(db),
		actions: new Actions(db),
		notify: new Notifier(db),
		scheduler: new Scheduler(db, tz),
		kv: new Kv(db),
		today: () => todayIn(tz),
		url: (path) => `${cfg.server.publicUrl.replace(/\/$/, "")}${path}`,
		modules: () => modules,
		ingest: (path, o) => intake.add(path, o),
	};

	const intake = new Intake(
		ctx,
		() => modules.flatMap((m) => m.handlers?.(ctx) ?? []),
		() => modules.flatMap((m) => m.extractors?.(ctx) ?? []),
	);

	for (const m of modules) {
		for (const job of m.jobs?.(ctx) ?? []) ctx.scheduler.add(job);
		for (const a of m.actions?.(ctx) ?? []) ctx.actions.register(a);
	}
	const kinds = new Set<string>();
	for (const e of intake.extractors()) {
		if (kinds.has(e.kind)) throw new Error(`two modules extract document kind ${e.kind}`);
		kinds.add(e.kind);
	}
	return { ctx, intake, modules };
}
