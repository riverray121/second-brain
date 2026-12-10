import type { Ctx } from "../../core/context.ts";
import { all, one } from "../../core/db.ts";
import { getMe } from "../../core/me.ts";
import { usdRate } from "../../core/money.ts";
import type { Props } from "../../core/ontology.ts";
import { daysBetween } from "../../core/time.ts";

/**
 * Tax year model. The checklist is derived from what the system already knows: finance accounts
 * (entity `account`, props institution/type/currency/country), interest income (entity `txn` with
 * category Income), past forms (`tax_doc`), and the owner's citizenship and location (`person:me`).
 * Rules here say what to check; they are not advice.
 */

export const SOURCES = {
	fbar: "https://www.irs.gov/businesses/small-businesses-self-employed/report-of-foreign-bank-and-financial-accounts-fbar",
	fbarDue: "https://www.fincen.gov/report-foreign-bank-and-financial-accounts",
	form8938: "https://www.irs.gov/businesses/comparison-of-form-8938-and-fbar-requirements",
	abroadExtension:
		"https://www.irs.gov/individuals/international-taxpayers/us-citizens-and-resident-aliens-abroad-automatic-2-month-extension-of-time-to-file",
	extension: "https://www.irs.gov/forms-pubs/about-form-4868",
	feie: "https://www.irs.gov/individuals/international-taxpayers/foreign-earned-income-exclusion",
	ftc: "https://www.irs.gov/individuals/international-taxpayers/foreign-tax-credit",
	w2Due: "https://www.irs.gov/forms-pubs/about-form-w-2",
	brokerDue: "https://www.irs.gov/instructions/i1099gi",
	taiwan: "https://www.etax.nat.gov.tw/etwmain/en/",
} as const;

export const FORMS = [
	"W-2",
	"1099-INT",
	"1099-DIV",
	"1099-B",
	"1099-NEC",
	"1099-MISC",
	"1099-K",
	"1099-R",
	"1099 consolidated",
	"1098",
	"1098-T",
	"1095",
	"5498",
	"TW withholding statement",
	"Return (US)",
	"Return (TW)",
	"Other",
] as const;
export type Form = (typeof FORMS)[number];

export type TaxDocFields = {
	year: number;
	form: Form;
	payer: string;
	country: string;
	currency: string;
	wages: number | null;
	federalWithheld: number | null;
	stateWithheld: number | null;
	foreignTaxPaid: number | null;
	interest: number | null;
	ordinaryDividends: number | null;
	proceeds: number | null;
	costBasis: number | null;
	otherIncome: number | null;
	formsIncluded?: string[];
	agi?: number | null;
	totalTax?: number | null;
	refund?: number | null;
};

export type TaxDocProps = TaxDocFields & { doc: string };

export interface Expected {
	id: string;
	form: string;
	payer: string;
	reason: string;
	/** When it is usually available, YYYY-MM-DD. */
	availableBy: string;
}

export interface Deadline {
	id: string;
	label: string;
	due: string;
	note: string;
	source: string;
}

export interface TaxYear extends Props {
	year: number;
	abroad: boolean;
	expected: (Expected & { received: string | null })[];
	received: { form: string; payer: string; doc: string }[];
	deadlines: (Deadline & { done: boolean })[];
	fbar: {
		required: boolean;
		aggregateMaxUsd: number;
		accounts: { id: string; name: string; maxUsd: number; currency: string }[];
	} | null;
	form8938: { mayApply: boolean; yearEndUsd: number; maxUsd: number } | null;
	considerations: { label: string; source: string }[];
}

export function slug(s: string): string {
	return (
		s
			.toLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, "-")
			.replace(/^-|-$/g, "") || "x"
	);
}

/** The tax year being filed: the previous year through October, the current one after. */
export function filingYear(today: string): number {
	const y = Number(today.slice(0, 4));
	return Number(today.slice(5, 7)) <= 10 ? y - 1 : y;
}

export function taxDocs(ctx: Ctx, year: number) {
	return ctx.onto.list<TaxDocProps>("tax_doc", {
		where: { "$.year": year },
		orderBy: "$.form",
		desc: false,
	});
}

export function isAbroad(ctx: Ctx): boolean {
	const me = getMe(ctx.onto);
	const us = (me.citizenships ?? []).some((c) => /^(us|usa|united states)/i.test(c.trim()));
	const inUs = /united states|\busa?\b|new york|california/i.test(me.location ?? "");
	return us && Boolean(me.location) && !inUs;
}

interface AccountRow {
	id: string;
	title: string | null;
	institution: string;
	type: string;
	currency: string;
	country: string;
}

function accounts(ctx: Ctx): AccountRow[] {
	return all<AccountRow>(
		ctx.db,
		`SELECT id, title, json_extract(props, '$.institution') institution, json_extract(props, '$.type') type,
		 json_extract(props, '$.currency') currency, COALESCE(json_extract(props, '$.country'), 'US') country
		 FROM entity WHERE type = 'account'`,
	);
}

/**
 * FBAR: required when the sum of each foreign account's highest balance during the year, in USD,
 * exceeds $10,000. Uses the system's daily rates; the filing itself uses Treasury's year-end rate.
 */
export function fbarTest(ctx: Ctx, year: number): NonNullable<TaxYear["fbar"]> {
	const out: NonNullable<TaxYear["fbar"]>["accounts"] = [];
	for (const a of accounts(ctx).filter((x) => x.country !== "US")) {
		const obs = all<{ day: string; value: number }>(
			ctx.db,
			"SELECT day, value FROM observation WHERE metric = 'balance' AND entity_id = ? AND day BETWEEN ? AND ?",
			a.id,
			`${year}-01-01`,
			`${year}-12-31`,
		);
		let max = 0;
		for (const o of obs) {
			const rate = usdRate(ctx.db, a.currency, o.day);
			if (!rate) continue;
			max = Math.max(max, Math.abs(o.value) / rate);
		}
		if (obs.length)
			out.push({
				id: a.id,
				name: a.title ?? a.institution,
				maxUsd: Math.round(max),
				currency: a.currency,
			});
	}
	const aggregate = out.reduce((s, a) => s + a.maxUsd, 0);
	return { required: aggregate > 10_000, aggregateMaxUsd: aggregate, accounts: out };
}

/** Form 8938 thresholds for a single filer living abroad: $200,000 at year end or $300,000 at any time. */
function form8938(
	ctx: Ctx,
	year: number,
	fbar: NonNullable<TaxYear["fbar"]>,
): NonNullable<TaxYear["form8938"]> {
	let yearEnd = 0;
	for (const a of accounts(ctx).filter((x) => x.country !== "US")) {
		const o = one<{ day: string; value: number }>(
			ctx.db,
			"SELECT day, value FROM observation WHERE metric = 'balance' AND entity_id = ? AND day <= ? ORDER BY day DESC LIMIT 1",
			a.id,
			`${year}-12-31`,
		);
		const rate = o ? usdRate(ctx.db, a.currency, o.day) : null;
		if (o && rate) yearEnd += Math.abs(o.value) / rate;
	}
	return {
		mayApply: yearEnd > 200_000 || fbar.aggregateMaxUsd > 300_000,
		yearEndUsd: Math.round(yearEnd),
		maxUsd: fbar.aggregateMaxUsd,
	};
}

function interestFrom(ctx: Ctx, accountId: string, year: number): number {
	return (
		one<{ v: number }>(
			ctx.db,
			`SELECT COALESCE(SUM(json_extract(props, '$.amount')), 0) v FROM entity WHERE type = 'txn'
			 AND json_extract(props, '$.account') = ? AND json_extract(props, '$.category') = 'Income'
			 AND json_extract(props, '$.description') LIKE '%interest%' AND json_extract(props, '$.date') BETWEEN ? AND ?`,
			accountId,
			`${year}-01-01`,
			`${year}-12-31`,
		)?.v ?? 0
	);
}

const OVERRIDES = (year: number) => `tax.expect.${year}`;

export interface Overrides {
	add: Expected[];
	remove: string[];
}

export function overrides(ctx: Ctx, year: number): Overrides {
	return ctx.kv.get<Overrides>(OVERRIDES(year), { add: [], remove: [] });
}

export function setExpectation(
	ctx: Ctx,
	year: number,
	form: string,
	payer: string,
	expected: boolean,
): Overrides {
	const o = overrides(ctx, year);
	const id = `${slug(form)}:${slug(payer)}`;
	o.remove = o.remove.filter((x) => x !== id);
	o.add = o.add.filter((x) => x.id !== id);
	if (expected)
		o.add.push({
			id,
			form,
			payer,
			reason: "you said to expect it",
			availableBy: `${year + 1}-02-15`,
		});
	else o.remove.push(id);
	ctx.kv.set(OVERRIDES(year), o);
	return o;
}

/** What documents to expect for a tax year, from accounts, past forms, and the owner's overrides. */
export function expectedDocs(ctx: Ctx, year: number): Expected[] {
	const f = year + 1;
	const out = new Map<string, Expected>();
	const add = (e: Omit<Expected, "id">) => {
		const id = `${slug(e.form)}:${slug(e.payer)}`;
		if (!out.has(id)) out.set(id, { id, ...e });
	};
	for (const a of accounts(ctx)) {
		if (a.country !== "US") continue;
		if (a.type === "brokerage")
			add({
				form: "1099 consolidated",
				payer: a.institution,
				reason: "brokerage account",
				availableBy: `${f}-02-15`,
			});
		if ((a.type === "checking" || a.type === "savings") && interestFrom(ctx, a.id, year) >= 10)
			add({
				form: "1099-INT",
				payer: a.institution,
				reason: "interest earned",
				availableBy: `${f}-01-31`,
			});
	}
	for (const d of taxDocs(ctx, year - 1)) {
		if (d.props.form === "W-2")
			add({
				form: "W-2",
				payer: d.props.payer,
				reason: `W-2 last year`,
				availableBy: `${f}-01-31`,
			});
		if (d.props.form === "TW withholding statement")
			add({
				form: "TW withholding statement",
				payer: d.props.payer,
				reason: "issued last year",
				availableBy: `${f}-02-10`,
			});
		for (const inc of d.props.formsIncluded ?? []) {
			const form = FORMS.find((x) => inc.toUpperCase().includes(x.toUpperCase()));
			if (form?.startsWith("1099") && !d.props.form.startsWith("Return (TW)"))
				add({
					form,
					payer: "per last return",
					reason: "on last year's return",
					availableBy: `${f}-02-15`,
				});
		}
	}
	const o = overrides(ctx, year);
	for (const e of o.add) out.set(e.id, e);
	for (const id of o.remove) out.delete(id);
	return [...out.values()];
}

/** A received document satisfies an expectation with the same form family and a matching payer. */
function satisfies(e: Expected, d: TaxDocProps): boolean {
	const fam = (s: string) =>
		/1099 consolidated|1099-b|1099-div/i.test(s) ? "broker" : s.toLowerCase();
	const formOk = fam(e.form) === fam(d.form) || (fam(e.form) === "broker" && /1099/.test(d.form));
	if (!formOk) return false;
	if (e.payer === "per last return") return true;
	const a = slug(e.payer).split("-");
	const b = slug(d.payer).split("-");
	return a.some((w) => w.length >= 3 && b.includes(w));
}

export function deadlines(
	year: number,
	abroad: boolean,
	fbarRequired: boolean,
	taiwan: boolean,
): Deadline[] {
	const f = year + 1;
	const out: Deadline[] = abroad
		? [
				{
					id: "us-return",
					label: "US tax return (living abroad)",
					due: `${f}-06-15`,
					note: `Automatic 2-month extension for filers abroad; interest on any tax owed runs from April 15. Form 4868 extends filing to October 15.`,
					source: SOURCES.abroadExtension,
				},
			]
		: [
				{
					id: "us-return",
					label: "US tax return",
					due: `${f}-04-15`,
					note: "Form 4868 extends filing (not payment) to October 15.",
					source: SOURCES.extension,
				},
			];
	if (fbarRequired)
		out.push({
			id: "fbar",
			label: "FBAR (FinCEN 114)",
			due: `${f}-10-15`,
			note: "Due April 15 with an automatic extension to October 15. Filed online with FinCEN, not with the tax return.",
			source: SOURCES.fbarDue,
		});
	if (taiwan)
		out.push({
			id: "tw-return",
			label: "Taiwan income tax return",
			due: `${f}-05-31`,
			note: "Filing window May 1 to May 31 for the previous calendar year's income.",
			source: SOURCES.taiwan,
		});
	return out;
}

export function doneItems(ctx: Ctx, year: number): string[] {
	return ctx.kv.get<string[]>(`tax.done.${year}`, []);
}

export function markDone(ctx: Ctx, year: number, id: string, done: boolean): string[] {
	const list = new Set(doneItems(ctx, year));
	if (done) list.add(id);
	else list.delete(id);
	ctx.kv.set(`tax.done.${year}`, [...list]);
	return [...list];
}

export function computeYear(ctx: Ctx, year: number): TaxYear {
	const docs = taxDocs(ctx, year).map((d) => d.props);
	const abroad = isAbroad(ctx);
	const fbar = abroad ? fbarTest(ctx, year) : null;
	const taiwan =
		/taiwan|taipei/i.test(getMe(ctx.onto).location ?? "") ||
		accounts(ctx).some((a) => a.country === "TW") ||
		docs.some((d) => d.country === "TW");
	const done = new Set(doneItems(ctx, year));
	const expected = expectedDocs(ctx, year).map((e) => {
		const hit = docs.find((d) => satisfies(e, d));
		return { ...e, received: hit?.doc ?? null };
	});
	return {
		year,
		abroad,
		expected,
		received: docs.map((d) => ({ form: d.form, payer: d.payer, doc: d.doc })),
		deadlines: deadlines(year, abroad, fbar?.required ?? false, taiwan).map((d) => ({
			...d,
			done: done.has(d.id),
		})),
		fbar,
		form8938: fbar ? form8938(ctx, year, fbar) : null,
		considerations: abroad
			? [
					{
						label:
							"Foreign Earned Income Exclusion (Form 2555) for wages earned while living abroad",
						source: SOURCES.feie,
					},
					{
						label: "Foreign Tax Credit (Form 1116) for income tax paid to Taiwan",
						source: SOURCES.ftc,
					},
				]
			: [],
	};
}

export function saveYear(ctx: Ctx, y: TaxYear): void {
	ctx.onto.upsert<TaxYear>({
		type: "tax_year",
		key: String(y.year),
		title: `Tax year ${y.year}`,
		props: y,
		source: "tax",
	});
}

export function daysUntil(today: string, due: string): number {
	return daysBetween(today, due);
}
