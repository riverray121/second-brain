import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import type { BrainModule } from "../src/core/module.ts";
import { noonOf } from "../src/core/ontology.ts";
import { addDays, ageOn, inWindow, localDay, localParts } from "../src/core/time.ts";
import { html, markdown, raw } from "../src/ui/html.ts";
import { testKernel } from "./helpers.ts";

test("observations aggregate by the owner's local day", () => {
	const { ctx } = testKernel();
	// 23:30 Singapore on Dec 1 is 15:30 UTC; 00:30 Singapore on Dec 2 is 16:30 UTC.
	ctx.onto.observe({
		metric: "activity.steps",
		at: "2026-12-01T15:30:00Z",
		value: 100,
		source: "t",
	});
	ctx.onto.observe({
		metric: "activity.steps",
		at: "2026-12-01T16:30:00Z",
		value: 50,
		source: "t",
	});
	ctx.onto.observe({
		metric: "activity.steps",
		at: "2026-12-01T16:30:00Z",
		value: 70,
		source: "t",
	});
	assert.deepEqual(
		ctx.onto.daily("activity.steps", "sum", "2026-12-01", "2026-12-02").map((r) => ({ ...r })),
		[
			{ day: "2026-12-01", value: 100 },
			{ day: "2026-12-02", value: 70 },
		],
	);
	assert.equal(ctx.onto.latest("activity.steps")?.value, 70);
});

test("entities upsert, merge, link, and filter by props", () => {
	const { ctx } = testKernel();
	ctx.onto.upsert({
		type: "txn",
		key: "a",
		props: { category: "Dining", amount: -12 },
		source: "t",
	});
	ctx.onto.upsert({
		type: "txn",
		key: "b",
		props: { category: "Groceries", amount: -40 },
		source: "t",
	});
	ctx.onto.upsert({ type: "txn", key: "a", props: { note: "x" }, source: "t", merge: true });
	ctx.onto.link("txn:a", "in", "account:chase");
	assert.deepEqual(ctx.onto.get("txn:a")?.props, { category: "Dining", amount: -12, note: "x" });
	assert.equal(ctx.onto.list("txn", { where: { "$.category": "Groceries" } }).length, 1);
	assert.deepEqual(ctx.onto.links("txn:a"), [{ src: "txn:a", rel: "in", dst: "account:chase" }]);
	ctx.onto.deleteBySource("t");
	assert.equal(ctx.onto.list("txn").length, 0);
});

test("raw store keeps one payload per id and reports changes", () => {
	const { ctx } = testKernel();
	assert.equal(ctx.raw.put("s", "k", "1", { a: 1 }).changed, true);
	assert.equal(ctx.raw.put("s", "k", "1", { a: 1 }).changed, false);
	assert.equal(ctx.raw.put("s", "k", "1", { a: 2 }).changed, true);
	assert.deepEqual(
		[...ctx.raw.iterate("s")].map((r) => r.payload),
		[{ a: 2 }],
	);
});

test("a raised finding updates in place and a dismissed one stays dismissed", () => {
	const { ctx } = testKernel();
	const base = { key: "x.1", module: "x", level: "digest" as const, title: "T", body: "B" };
	const first = ctx.insights.raise(base);
	const again = ctx.insights.raise({ ...base, body: "B2" });
	assert.equal(again.id, first.id);
	assert.equal(again.body, "B2");
	ctx.insights.setStatus(first.id, "dismissed");
	assert.equal(ctx.insights.raise({ ...base, level: "urgent" }).status, "dismissed");
	assert.equal(ctx.insights.undeliveredUrgent().length, 0);
});

test("resolveMissing resolves findings whose condition cleared", () => {
	const { ctx } = testKernel();
	ctx.insights.raise({ key: "m.a", module: "m", level: "info", title: "a", body: "" });
	ctx.insights.raise({ key: "m.b", module: "m", level: "info", title: "b", body: "" });
	ctx.insights.resolveMissing("m.", new Set(["m.a"]));
	assert.deepEqual(
		ctx.insights.list().map((i) => i.key),
		["m.a"],
	);
});

test("actions wait for approval when the adapter asks and run once approved", async () => {
	const { ctx } = testKernel();
	const ran: string[] = [];
	const Params = z.object({ to: z.string() });
	ctx.actions.register({
		id: "test.send",
		description: "test",
		params: Params,
		needsApproval: () => true,
		run: async (p) => {
			const { to } = Params.parse(p);
			ran.push(to);
			return { summary: `sent to ${to}` };
		},
	});
	const a = ctx.actions.propose({
		adapter: "test.send",
		title: "t",
		params: { to: "mom" },
		origin: "test",
	});
	assert.equal(a.status, "proposed");
	await ctx.actions.drain();
	assert.deepEqual(ran, []);
	ctx.actions.approve(a.id);
	await ctx.actions.drain();
	assert.deepEqual(ran, ["mom"]);
	assert.equal(ctx.actions.get(a.id)?.status, "done");
	assert.throws(() =>
		ctx.actions.propose({ adapter: "test.send", title: "t", params: {}, origin: "test" }),
	);
});

test("intake hands a file to the module handler that matches it", async () => {
	const mod: BrainModule = {
		id: "probe",
		title: "Probe",
		description: "test",
		icon: "file",
		handlers: (ctx) => [
			{
				id: "probe.csv",
				match: (d) => d.filename.endsWith(".probe"),
				handle: async (d) => {
					ctx.onto.observe({
						metric: "probe.size",
						at: "2026-12-01T00:00:00Z",
						value: d.size,
						source: "probe",
					});
					return { kind: "probe", domain: "other", title: "Probe file", summary: "ok" };
				},
			},
		],
	};
	const k = testKernel([mod]);
	const file = join(k.ctx.cfg.paths.data, "x.probe");
	writeFileSync(file, "hello");
	const doc = k.intake.add(file, { origin: "test" });
	await k.intake.drain();
	assert.equal(k.ctx.vault.get(doc.id)?.status, "understood");
	assert.equal(k.ctx.onto.latest("probe.size")?.value, 5);
	assert.equal(k.intake.add(file, { origin: "test" }).id, doc.id, "same bytes, same document");
	assert.equal(k.ctx.vault.search("Probe")[0]?.id, doc.id);
});

test("time helpers use the owner's zone", () => {
	assert.equal(localDay("2026-12-01T16:30:00Z", "Asia/Singapore"), "2026-12-02");
	assert.equal(noonOf("2026-12-02", "Asia/Singapore"), "2026-12-02T04:00:00.000Z");
	assert.equal(noonOf("2026-07-02", "America/New_York"), "2026-07-02T16:00:00.000Z");
	assert.equal(addDays("2026-12-31", 1), "2027-01-01");
	assert.equal(ageOn("1998-12-11", "2026-12-10"), 27);
	const p = localParts(new Date("2026-12-10T15:00:00Z"), "Asia/Singapore");
	assert.equal(p.hour, 23);
	assert.equal(inWindow(p, "22:30", "08:30"), true);
});

test("html escapes values and markdown stays safe", () => {
	assert.equal(html`<p>${"<b>"}</p>`.value, "<p>&lt;b&gt;</p>");
	assert.equal(html`${raw("<i>")}${[1, null, "a"]}`.value, "<i>1a");
	const md = markdown("**hi** <script>\n- a\n- b\n[x](javascript:alert(1))").value;
	assert.ok(md.includes("<strong>hi</strong> &lt;script&gt;"));
	assert.ok(md.includes("<ul><li>a</li><li>b</li></ul>"));
	assert.ok(!md.includes('href="javascript'));
});

test("observations of two entities at one instant are kept apart", () => {
	const { ctx } = testKernel();
	const at = "2026-12-01T04:00:00Z";
	ctx.onto.observe({ metric: "balance", at, value: 10, entityId: "account:a", source: "s" });
	ctx.onto.observe({ metric: "balance", at, value: 20, entityId: "account:b", source: "s" });
	ctx.onto.observe({ metric: "balance", at, value: 11, entityId: "account:a", source: "s" });
	ctx.onto.observe({ metric: "mood", at, value: 3, source: "s" });
	ctx.onto.observe({ metric: "mood", at, value: 4, source: "s" });
	assert.deepEqual(
		ctx.onto.series("balance").map((o) => [o.entityId, o.value]),
		[
			["account:a", 11],
			["account:b", 20],
		],
	);
	assert.equal(ctx.onto.series("mood").length, 1);
});

test("noonOf handles zones far from UTC and half-hour offsets", () => {
	assert.equal(noonOf("2026-12-10", "Pacific/Auckland"), "2026-12-09T23:00:00.000Z");
	assert.equal(noonOf("2026-12-10", "Asia/Kolkata"), "2026-12-10T06:30:00.000Z");
	assert.equal(
		localDay(noonOf("2026-12-10", "Pacific/Kiritimati"), "Pacific/Kiritimati"),
		"2026-12-10",
	);
});

test("browser writes need the app's header; bearer endpoints and reads do not", async () => {
	process.env.TAILSCALE_OWNER_LOGIN = "owner@example.com";
	process.env.BRAIN_TOKEN = "test-token";
	const { createApp } = await import("../src/surfaces/web/server.ts");
	const app = createApp(testKernel());
	const viaTailnet = {
		"x-forwarded-for": "100.1.1.1",
		"tailscale-user-login": "owner@example.com",
	};
	const post = (headers: Record<string, string>) =>
		app.request("/api/insights/1/done", { method: "POST", headers });
	assert.equal((await post(viaTailnet)).status, 403, "no app header");
	assert.equal(
		(await post({ ...viaTailnet, "x-brain": "1", "sec-fetch-site": "cross-site" })).status,
		403,
		"cross-site",
	);
	assert.notEqual(
		(await post({ ...viaTailnet, "x-brain": "1", "sec-fetch-site": "same-origin" })).status,
		403,
	);
	assert.equal(
		(await app.request("/", { headers: { ...viaTailnet, "tailscale-user-login": "x@y.z" } }))
			.status,
		403,
		"another tailnet login",
	);
	assert.equal(
		(await app.request("/mcp", { method: "POST" })).status,
		401,
		"mcp checks its own token",
	);
});

test("locked documents wait under one finding and requeue when the passwords change", () => {
	const k = testKernel();
	const file = join(k.ctx.cfg.paths.data, "statement.txt");
	writeFileSync(file, "locked");
	const doc = k.ctx.vault.add(file, { origin: "test" }).doc;
	k.ctx.vault.update(doc.id, { status: "locked", error: "password-protected" });
	assert.equal(k.intake.retryLocked(), 0, "no passwords yet, nothing new to try");
	process.env.PDF_PASSWORDS = "A123456789";
	assert.equal(k.intake.retryLocked(), 1, "a new password requeues it");
	k.ctx.vault.update(doc.id, { status: "locked" });
	assert.equal(k.intake.retryLocked(), 0, "same passwords, nothing to retry");
	k.ctx.vault.update(doc.id, { status: "understood" });
	k.intake.retryLocked();
	assert.equal(k.ctx.insights.list().filter((i) => i.key === "core.documents-locked").length, 0);
});
