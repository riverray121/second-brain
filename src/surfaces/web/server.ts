import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { secret } from "../../core/env.ts";
import type { Kernel } from "../../core/kernel.ts";
import { updateMe } from "../../core/me.ts";
import { turnView } from "../../ui/blocks.ts";
import { startTurn, turn } from "../agent.ts";
import { mcpHandler } from "../mcp/server.ts";
import * as pages from "./pages.ts";

/** Endpoints for non-browser clients; each checks its own bearer token. */
const BEARER_PATHS = ["/mcp", "/health/ingest/"];

const STATIC = join(import.meta.dirname, "static");
const STATIC_TYPES: Record<string, string> = {
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	svg: "image/svg+xml",
	png: "image/png",
	webmanifest: "application/manifest+json",
};

/**
 * The web app and the MCP endpoint on one port, bound to loopback. Tailscale Serve is the only way
 * in from other devices; a request it forwards must come from the owner's tailnet login.
 */
export function createApp(k: Kernel): Hono {
	const { ctx, intake } = k;
	const app = new Hono();
	const owner = secret("TAILSCALE_OWNER_LOGIN");

	if (!owner)
		throw new Error("TAILSCALE_OWNER_LOGIN is not set; the app refuses to serve without it");

	app.use("*", async (c, next) => {
		const forwarded = c.req.header("x-forwarded-for");
		if (forwarded && c.req.header("tailscale-user-login") !== owner) {
			return c.text("forbidden", 403);
		}
		// Tailscale vouches for the device, not the page, so any site open in the owner's browser could
		// post here. Browser writes must carry a header only this app's own script sets; a cross-site
		// page cannot add it without a CORS preflight, which this server never grants. Bearer-token
		// endpoints (MCP, webhooks) are for non-browser clients and check their own token.
		if (
			c.req.method !== "GET" &&
			c.req.method !== "HEAD" &&
			!BEARER_PATHS.some((p) => c.req.path.startsWith(p))
		) {
			const site = c.req.header("sec-fetch-site");
			if (c.req.header("x-brain") !== "1" || (site && site !== "same-origin")) {
				return c.text("forbidden: cross-site write", 403);
			}
		}
		await next();
	});

	app.all("/mcp", (c) => mcpHandler(k, secret("BRAIN_TOKEN"))(c.req.raw));

	app.get("/static/:file", (c) => {
		const file = c.req.param("file");
		if (!/^[\w.-]+$/.test(file)) return c.notFound();
		const type = STATIC_TYPES[file.split(".").pop() ?? ""];
		if (!type) return c.notFound();
		try {
			return c.body(readFileSync(join(STATIC, file)), 200, {
				"content-type": type,
				"cache-control": "no-cache",
			});
		} catch {
			return c.notFound();
		}
	});

	app.get("/file/:id", (c) => {
		const d = ctx.vault.get(c.req.param("id"));
		if (!d) return c.notFound();
		// Files come from outside (email, uploads): only images and PDFs display inline, and nothing
		// served from the vault may run script on this origin.
		const inline =
			(d.mime.startsWith("image/") && d.mime !== "image/svg+xml") || d.mime === "application/pdf";
		return c.body(readFileSync(d.path), 200, {
			"content-type": inline ? d.mime : "application/octet-stream",
			"content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(d.filename)}`,
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox",
		});
	});

	app.get("/", async (c) => c.html(await pages.todayPage(k)));
	app.get("/more", (c) => c.html(pages.morePage(k)));
	app.get("/vault", (c) =>
		c.html(pages.vaultPage(k, { q: c.req.query("q"), domain: c.req.query("domain") })),
	);
	app.get("/vault/:id", (c) => {
		const p = pages.documentPage(k, c.req.param("id"));
		return p ? c.html(p) : c.notFound();
	});
	app.get("/insights", (c) => c.html(pages.insightsPage(k, c.req.query("show"))));
	app.get("/insights/:id", (c) => {
		const p = pages.insightPage(k, Number(c.req.param("id")));
		return p ? c.html(p) : c.notFound();
	});
	app.get("/actions", (c) => c.html(pages.actionsPage(k)));
	app.get("/connections", (c) => c.html(pages.connectionsPage(k)));
	app.get("/system", (c) => c.html(pages.systemPage(k)));
	app.get("/me", (c) => c.html(pages.mePage(k)));
	app.get("/digest/:day", (c) => {
		const p = pages.digestPage(k, c.req.param("day"));
		return p ? c.html(p) : c.notFound();
	});

	// ---------- API ----------

	const saveUploads = async (form: FormData): Promise<{ id: string; filename: string }[]> => {
		const dir = join(ctx.cfg.paths.data, "cache", "uploads");
		mkdirSync(dir, { recursive: true });
		const out: { id: string; filename: string }[] = [];
		for (const f of form.getAll("files")) {
			if (!(f instanceof File) || f.size === 0) continue;
			const path = join(dir, `${Date.now()}-${f.name.replace(/[^\w.-]+/g, "_")}`);
			writeFileSync(path, Buffer.from(await f.arrayBuffer()));
			const doc = intake.add(path, {
				origin: "app",
				filename: f.name,
				note: String(form.get("text") ?? "") || null,
			});
			out.push({ id: doc.id, filename: f.name });
		}
		return out;
	};

	app.post("/api/capture", async (c) => {
		const form = await c.req.formData();
		const text = String(form.get("text") ?? "").trim();
		const attachments = await saveUploads(form);
		if (!text && attachments.length === 0) return c.text("nothing to send", 400);
		const { owner: o, reply } = startTurn(k, text, attachments, "app");
		return c.html(`${turnView(o).value}${turnView(reply).value}`);
	});

	app.post("/api/upload", async (c) => {
		const files = await saveUploads(await c.req.formData());
		return c.json({ files });
	});

	app.get("/api/turn/:id", (c) => {
		const t = turn(ctx.db, Number(c.req.param("id")));
		return t ? c.html(turnView(t).value) : c.notFound();
	});

	app.post("/api/actions/:id/:verb{approve|cancel}", (c) => {
		const id = Number(c.req.param("id"));
		const a = c.req.param("verb") === "approve" ? ctx.actions.approve(id) : ctx.actions.cancel(id);
		return c.json(a);
	});

	app.post("/api/insights/:id/:status{seen|done|dismissed}", (c) =>
		c.json(
			ctx.insights.setStatus(
				Number(c.req.param("id")),
				c.req.param("status") as "seen" | "done" | "dismissed",
			),
		),
	);

	app.post("/api/insights/:id/act", async (c) => {
		const i = ctx.insights.byId(Number(c.req.param("id")));
		const { label } = z.object({ label: z.string() }).parse(await c.req.json());
		const s = i?.suggestions?.find((x) => x.label === label);
		if (!i || !s?.action) return c.text("no such suggestion", 404);
		const a = ctx.actions.propose({
			adapter: s.action.adapter,
			title: label,
			params: s.action.params,
			origin: `insight ${i.id}`,
		});
		ctx.insights.setStatus(i.id, "done");
		return c.json(a);
	});

	app.post("/api/documents/:id/retry", (c) => {
		intake.retry(c.req.param("id"));
		return c.json({ ok: true });
	});

	app.post("/api/jobs/:id/run", (c) => {
		ctx.scheduler.trigger(c.req.param("id")).catch(() => undefined);
		return c.json({ started: true });
	});

	app.post("/api/me", async (c) => {
		const body = (await c.req.json()) as Record<string, string>;
		const clean = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== ""));
		const patch = {
			...clean,
			...(clean.heightCm ? { heightCm: Number(clean.heightCm) } : {}),
			...(clean.citizenships
				? {
						citizenships: clean.citizenships
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean),
					}
				: {}),
		};
		return c.json(updateMe(ctx.onto, patch));
	});

	for (const m of k.modules) {
		const sub = new Hono();
		m.routes?.(sub, ctx);
		app.route(`/${m.id}`, sub);
	}

	app.onError((err, c) => c.text(err.message, 500));
	return app;
}
