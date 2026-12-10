import assert from "node:assert/strict";
import { test } from "node:test";
import { updateMe } from "../src/core/me.ts";
import { noonOf } from "../src/core/ontology.ts";
import { taxModule } from "../src/modules/tax/index.ts";
import {
	computeYear,
	deadlines,
	fbarTest,
	filingYear,
	type TaxDocProps,
} from "../src/modules/tax/rules.ts";
import { testKernel } from "./helpers.ts";

const TZ = "Asia/Taipei";

function account(k: ReturnType<typeof testKernel>, key: string, props: Record<string, unknown>) {
	return k.ctx.onto.upsert({ type: "account", key, title: key, props, source: "finance" });
}

test("the filing year is last year through October", () => {
	assert.equal(filingYear("2027-03-01"), 2026);
	assert.equal(filingYear("2026-12-10"), 2026);
});

test("FBAR sums each foreign account's highest balance in USD", () => {
	const k = testKernel([taxModule]);
	k.ctx.onto.observe({
		metric: "fx.TWD",
		at: noonOf("2026-01-01", TZ),
		value: 32,
		source: "finance.fx",
	});
	const a = account(k, "fubon-1", {
		institution: "Example Bank",
		type: "savings",
		currency: "TWD",
		country: "TW",
	});
	const b = account(k, "esun-2", {
		institution: "Second Example Bank",
		type: "checking",
		currency: "TWD",
		country: "TW",
	});
	const us = account(k, "chase-3", {
		institution: "Chase",
		type: "checking",
		currency: "USD",
		country: "US",
	});
	const bal = (id: string, day: string, value: number) =>
		k.ctx.onto.observe({
			metric: "balance",
			at: noonOf(day, TZ),
			value,
			entityId: id,
			source: `finance:${id}`,
		});
	bal(a.id, "2026-03-01", 160_000);
	bal(a.id, "2026-06-01", 224_000);
	bal(b.id, "2026-09-01", 128_000);
	bal(us.id, "2026-09-01", 50_000);
	const r = fbarTest(k.ctx, 2026);
	assert.equal(r.aggregateMaxUsd, 11_000);
	assert.equal(r.required, true);
	assert.deepEqual(r.accounts.map((x) => x.maxUsd).sort(), [4000, 7000]);
});

test("the checklist expects forms from accounts and past W-2s, and matches received ones", () => {
	const k = testKernel([taxModule]);
	updateMe(k.ctx.onto, { citizenships: ["US"], location: "Taipei, Taiwan" });
	account(k, "robinhood-brokerage", {
		institution: "Robinhood",
		type: "brokerage",
		currency: "USD",
		country: "US",
	});
	const doc = (year: number, form: string, payer: string): TaxDocProps => ({
		year,
		form: form as TaxDocProps["form"],
		payer,
		country: "US",
		currency: "USD",
		doc: `D-${form}-${year}`,
		wages: null,
		federalWithheld: null,
		stateWithheld: null,
		foreignTaxPaid: null,
		interest: null,
		ordinaryDividends: null,
		proceeds: null,
		costBasis: null,
		otherIncome: null,
	});
	k.ctx.onto.upsert({
		type: "tax_doc",
		key: "2025-w2-acme",
		props: doc(2025, "W-2", "Acme Corp"),
		source: "tax",
	});
	k.ctx.onto.upsert({
		type: "tax_doc",
		key: "2026-1099-robinhood",
		props: doc(2026, "1099 consolidated", "Robinhood Markets Inc"),
		source: "tax",
	});
	const y = computeYear(k.ctx, 2026);
	assert.equal(y.abroad, true);
	const byForm = Object.fromEntries(y.expected.map((e) => [e.form, e.received]));
	assert.equal(byForm["1099 consolidated"], "D-1099 consolidated-2026");
	assert.equal(byForm["W-2"], null);
	assert.deepEqual(
		y.deadlines.map((d) => [d.id, d.due]),
		[
			["us-return", "2027-06-15"],
			["tw-return", "2027-05-31"],
		],
	);
	assert.equal(y.considerations.length, 2);
});

test("deadlines for a filer in the US with an FBAR", () => {
	assert.deepEqual(
		deadlines(2026, false, true, false).map((d) => [d.id, d.due]),
		[
			["us-return", "2027-04-15"],
			["fbar", "2027-10-15"],
		],
	);
});

test("the tax pages render", async () => {
	const { Hono } = await import("hono");
	const k = testKernel([taxModule]);
	updateMe(k.ctx.onto, { citizenships: ["US"], location: "Taipei, Taiwan" });
	account(k, "fubon-1", {
		institution: "Example Bank",
		type: "savings",
		currency: "TWD",
		country: "TW",
	});
	const app = new Hono();
	taxModule.routes?.(app, k.ctx);
	for (const path of ["/", "/2025"]) {
		const res = await app.request(path);
		assert.equal(res.status, 200, path);
	}
	assert.ok(await taxModule.brief?.(k.ctx));
});
