import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { Extractor } from "../../core/module.ts";
import { addDays } from "../../core/time.ts";
import { noticeDate, SOURCE, upsertDeadline } from "./deadlines.ts";

/** Life-admin documents become records (entity per document) and the deadlines they imply. */

const typed = <S extends z.ZodType>(e: Extractor<S>) => e as unknown as Extractor;
const date = () => z.string().nullable().describe("YYYY-MM-DD or null");

const IdDoc = z.object({
	docType: z.enum([
		"passport",
		"residence_permit",
		"drivers_license",
		"visa",
		"national_id",
		"other",
	]),
	holder: z.string().nullable(),
	numberLast4: z.string().nullable().describe("Only the last 4 characters of the document number"),
	issuingCountry: z.string().nullable(),
	issued: date(),
	expires: date(),
});

const Insurance = z.object({
	insurer: z.string(),
	type: z.string().describe("health, travel, renters, life, vehicle, ..."),
	policyLast4: z.string().nullable(),
	premium: z.number().nullable(),
	currency: z.string().nullable(),
	premiumPeriod: z.enum(["monthly", "quarterly", "yearly", "one-time"]).nullable(),
	start: date(),
	renewal: date().describe("Renewal or end date"),
	coverage: z.string().describe("One or two sentences on what it covers and the deductible"),
});

const Contract = z.object({
	kind: z.string().describe("lease, phone plan, gym, employment, service, ..."),
	party: z.string().describe("The other party"),
	start: date(),
	end: date(),
	notice: z
		.object({ amount: z.number().positive(), unit: z.enum(["days", "weeks", "months"]) })
		.nullable()
		.describe("Notice needed to end or not renew"),
	renewal: z.string().nullable().describe("Renewal terms in one sentence"),
	amount: z.number().nullable(),
	currency: z.string().nullable(),
	period: z.enum(["monthly", "yearly", "one-time"]).nullable(),
	deposit: z.number().nullable(),
});

const Bill = z.object({
	biller: z.string(),
	amount: z.number(),
	currency: z.string(),
	due: date(),
	period: z.string().nullable().describe("Billing period, e.g. 2026-11"),
	accountLast4: z.string().nullable(),
	autopay: z.boolean().nullable(),
});

const Warranty = z.object({
	product: z.string(),
	seller: z.string().nullable(),
	purchased: date(),
	warrantyEnds: date(),
	price: z.number().nullable(),
	currency: z.string().nullable(),
});

const LABEL: Record<z.infer<typeof IdDoc>["docType"], string> = {
	passport: "passport",
	residence_permit: "residence permit (ARC)",
	drivers_license: "driver's license",
	visa: "visa",
	national_id: "ID card",
	other: "ID document",
};

function record(
	ctx: Ctx,
	type: string,
	docId: string,
	title: string,
	props: Record<string, unknown>,
) {
	const e = ctx.onto.upsert({
		type,
		key: docId,
		title,
		source: SOURCE,
		props: { ...props, docId },
	});
	ctx.onto.link(e.id, "from", `document:${docId}`);
	return e;
}

export function adminExtractors(ctx: Ctx): Extractor[] {
	return [
		typed({
			kind: "id_document",
			domain: "admin",
			description:
				"A passport, residence permit or ARC, driver's license, visa, or national ID card.",
			prompt: "Never copy the full document number: give only its last 4 characters.",
			schema: IdDoc,
			apply: async (doc, d) => {
				const label = LABEL[d.docType];
				record(ctx, "id_document", doc.id, `${d.issuingCountry ?? ""} ${label}`.trim(), d);
				if (!d.expires) return `${label}, no expiry date`;
				// Many countries refuse entry on a passport with under six months left, so renewal starts then.
				const due = d.docType === "passport" ? addDays(d.expires, -180) : d.expires;
				upsertDeadline(ctx, {
					key: `doc-${doc.id}`,
					title:
						d.docType === "passport" ? `Renew ${label} (expires ${d.expires})` : `Renew ${label}`,
					due,
					kind: "expiry",
					note:
						d.docType === "passport"
							? "Six months of validity is often required for travel."
							: null,
					docId: doc.id,
				});
				return `${label}, expires ${d.expires}`;
			},
		}),
		typed({
			kind: "insurance_policy",
			domain: "admin",
			description: "An insurance policy, certificate, or renewal notice.",
			prompt: "Summarize coverage in plain words. Premiums exactly as printed.",
			schema: Insurance,
			apply: async (doc, d) => {
				record(ctx, "insurance_policy", doc.id, `${d.insurer} ${d.type}`, d);
				if (d.renewal)
					upsertDeadline(ctx, {
						key: `doc-${doc.id}`,
						title: `${d.insurer} ${d.type} insurance renews`,
						due: d.renewal,
						kind: "renewal",
						note: d.premium
							? `Premium ${d.premium} ${d.currency ?? ""} ${d.premiumPeriod ?? ""}`.trim()
							: null,
						docId: doc.id,
					});
				return `${d.insurer} ${d.type} insurance${d.renewal ? `, renews ${d.renewal}` : ""}`;
			},
		}),
		typed({
			kind: "lease_or_contract",
			domain: "admin",
			description:
				"A lease, rental agreement, phone or internet plan, gym membership, or other service contract with an end date or renewal.",
			prompt: "Give the notice period as stated (amount and unit). Amounts exactly as printed.",
			schema: Contract,
			apply: async (doc, d) => {
				record(ctx, "contract", doc.id, `${d.kind}: ${d.party}`, d);
				if (!d.end) return `${d.kind} with ${d.party}, no end date`;
				if (d.notice) {
					const by = noticeDate(d.end, d.notice.amount, d.notice.unit);
					upsertDeadline(ctx, {
						key: `doc-${doc.id}-notice`,
						title: `Decide on ${d.kind} with ${d.party}: give notice or renew`,
						due: by,
						kind: "notice",
						note: `Ends ${d.end}; ${d.notice.amount} ${d.notice.unit} notice.${d.renewal ? ` ${d.renewal}` : ""}`,
						docId: doc.id,
					});
				}
				upsertDeadline(ctx, {
					key: `doc-${doc.id}-end`,
					title: `${d.kind} with ${d.party} ends`,
					due: d.end,
					kind: "expiry",
					docId: doc.id,
				});
				return `${d.kind} with ${d.party}, ends ${d.end}`;
			},
		}),
		typed({
			kind: "bill",
			domain: "admin",
			description:
				"A utility, phone, internet, or other recurring bill with an amount due (not a bank or credit card statement).",
			prompt: "Amount due and due date exactly as printed.",
			schema: Bill,
			apply: async (doc, d) => {
				record(ctx, "bill", doc.id, `${d.biller} ${d.period ?? ""}`.trim(), d);
				if (d.due && !d.autopay && d.due >= ctx.today())
					upsertDeadline(ctx, {
						key: `doc-${doc.id}`,
						title: `Pay ${d.biller}: ${d.amount} ${d.currency}`,
						due: d.due,
						kind: "payment",
						docId: doc.id,
					});
				return `${d.biller} bill ${d.amount} ${d.currency}${d.due ? ` due ${d.due}` : ""}${d.autopay ? " (autopay)" : ""}`;
			},
		}),
		typed({
			kind: "warranty",
			domain: "admin",
			description:
				"A product warranty card, purchase receipt with warranty terms, or extended warranty.",
			prompt:
				"Compute the warranty end from purchase date and stated length when only the length is printed.",
			schema: Warranty,
			apply: async (doc, d) => {
				record(ctx, "warranty", doc.id, d.product, d);
				if (d.warrantyEnds && d.warrantyEnds >= ctx.today())
					upsertDeadline(ctx, {
						key: `doc-${doc.id}`,
						title: `Warranty ends: ${d.product}`,
						due: d.warrantyEnds,
						kind: "expiry",
						note: "Check it works fully before this date.",
						docId: doc.id,
					});
				return `${d.product} warranty${d.warrantyEnds ? ` until ${d.warrantyEnds}` : ""}`;
			},
		}),
	];
}
