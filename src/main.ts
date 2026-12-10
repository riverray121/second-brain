import { serve } from "@hono/node-server";
import { loadConfig } from "./core/config.ts";
import { loadEnv } from "./core/env.ts";
import { actionPushes, coreJobs } from "./core/jobs.ts";
import { createKernel } from "./core/kernel.ts";
import { errorMessage, log } from "./core/log.ts";
import { allModules } from "./modules/index.ts";
import { createApp } from "./surfaces/web/server.ts";

// BRAIN_ROOT points a second instance (a scratch copy for trying things) at its own config, .env and data.
const root = process.env.BRAIN_ROOT ?? new URL("..", import.meta.url).pathname;
loadEnv(root);
const cfg = loadConfig(root);
const kernel = createKernel({ root, cfg, allModules });
for (const job of coreJobs(kernel)) kernel.ctx.scheduler.add(job);
kernel.ctx.actions.recover();
actionPushes(kernel);

const app = createApp(kernel);
serve({ fetch: app.fetch, port: cfg.server.port, hostname: "127.0.0.1" }, (info) =>
	log.info("second brain up", { port: info.port, modules: kernel.modules.map((m) => m.id) }),
);
kernel.ctx.scheduler.start();

process.on("unhandledRejection", (err) =>
	log.error("unhandled rejection", { error: errorMessage(err) }),
);
for (const sig of ["SIGTERM", "SIGINT"] as const) {
	process.on(sig, () => {
		kernel.ctx.scheduler.stop();
		kernel.ctx.db.close();
		process.exit(0);
	});
}
