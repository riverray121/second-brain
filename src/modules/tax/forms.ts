import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { Extractor } from "../../core/module.ts";
import type { Doc } from "../../core/vault.ts";
import { FORMS, slug, type TaxDocFields, type TaxDocProps } from "./rules.ts";

/** Reads tax forms and returns into `tax_doc` entities, keyed by year, form, and payer. */

const n = z.number().nullable();

const TaxForm = z.object({
	taxYear: z.number().int().describe("The tax year the form reports, not the year it was issued"),
	form: z.enum(FORMS),
	payer: z.string().describe("Employer, bank, broker, or other issuer"),
	country: z.string().describe("Two-letter country of the issuer, e.g. US or TW"),
	currency: z.string().length(3),
	wages: n.describe("W-2 box 1, or wages on a Taiwan withholding statement"),
	federalWithheld: n.describe("Federal (or Taiwan national) income tax withheld"),
	stateWithheld: n,
	foreignTaxPaid: n,
	interest: n,
	ordinaryDividends: n,
	proceeds: n.describe("1099-B total proceeds"),
	costBasis: n,
	otherIncome: n.describe(
		"Nonemployee compensation, miscellaneous income, or other income on the form",
	),
	boxes: z
		.array(z.object({ box: z.string(), label: z.string(), amount: z.number() }))
		.describe("Every numbered box with a value"),
});

const TaxReturn = z.object({
	taxYear: z.number().int(),
	jurisdiction: z.enum(["US", "TW"]),
	filingStatus: z.string().nullable(),
	agi: n.describe("Adjusted gross income (or Taiwan total income)"),
	totalTax: n,
	refund: n.describe("Refund as positive, amount owed as negative"),
	formsIncluded: z
		.array(z.string())
		.describe("Forms and schedules attached, e.g. 1099-INT, Schedule B, Form 2555, Form 1116"),
	currency: z.string().length(3),
});

function store(ctx: Ctx, doc: Doc, p: TaxDocFields): string {
	const key = `${p.year}-${slug(p.form)}-${slug(p.payer)}`;
	ctx.onto.upsert<TaxDocProps>({
		type: "tax_doc",
		key,
		title: `${p.form} ${p.payer} ${p.year}`,
		props: { ...p, doc: doc.id },
		source: "tax",
	});
	return key;
}

export function extractors(ctx: Ctx): Extractor[] {
	const form: Extractor<typeof TaxForm> = {
		kind: "tax_form",
		domain: "tax",
		description:
			"An information return for income taxes: W-2, any 1099 (INT, DIV, B, NEC, MISC, K, R, consolidated brokerage 1099), 1098, 1098-T, 1095, 5498, or a Taiwan withholding statement (各類所得扣繳暨免扣繳憑單)",
		prompt:
			"Identify the form and its tax year, the issuer, and the amounts in its boxes. For a consolidated brokerage 1099 use form '1099 consolidated' and fill interest, dividends, proceeds, and cost basis from its summary.",
		schema: TaxForm,
		apply: async (doc, d) => {
			store(ctx, doc, {
				year: d.taxYear,
				form: d.form,
				payer: d.payer,
				country: d.country.toUpperCase(),
				currency: d.currency.toUpperCase(),
				wages: d.wages,
				federalWithheld: d.federalWithheld,
				stateWithheld: d.stateWithheld,
				foreignTaxPaid: d.foreignTaxPaid,
				interest: d.interest,
				ordinaryDividends: d.ordinaryDividends,
				proceeds: d.proceeds,
				costBasis: d.costBasis,
				otherIncome: d.otherIncome,
			});
			return `${d.form} from ${d.payer} for ${d.taxYear}.`;
		},
	};
	const ret: Extractor<typeof TaxReturn> = {
		kind: "tax_return",
		domain: "tax",
		description:
			"A filed or prepared income tax return: US Form 1040 (any year, with schedules) or a Taiwan individual income tax return",
		prompt:
			"Read the tax year, filing status, AGI, total tax, refund or amount owed, and list every form and schedule included.",
		schema: TaxReturn,
		apply: async (doc, d) => {
			store(ctx, doc, {
				year: d.taxYear,
				form: d.jurisdiction === "US" ? "Return (US)" : "Return (TW)",
				payer: d.jurisdiction === "US" ? "IRS" : "Taiwan National Taxation Bureau",
				country: d.jurisdiction,
				currency: d.currency.toUpperCase(),
				wages: null,
				federalWithheld: null,
				stateWithheld: null,
				foreignTaxPaid: null,
				interest: null,
				ordinaryDividends: null,
				proceeds: null,
				costBasis: null,
				otherIncome: null,
				formsIncluded: d.formsIncluded,
				agi: d.agi,
				totalTax: d.totalTax,
				refund: d.refund,
			});
			return `${d.jurisdiction} return for ${d.taxYear}: AGI ${d.agi ?? "?"}, ${d.refund === null ? "" : d.refund >= 0 ? `refund ${d.refund}` : `owed ${-d.refund}`}.`;
		},
	};
	return [form, ret];
}
