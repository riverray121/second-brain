import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import type { Extractor, FileHandler } from "../../core/module.ts";
import { addDays } from "../../core/time.ts";
import type { Doc } from "../../core/vault.ts";
import { categorizeLocal } from "./categorize.ts";
import {
	type AccountType,
	addTxn,
	recordBalance,
	type Txn,
	type TxnProps,
	txnRows,
	upsertAccount,
} from "./model.ts";
import {
	CSV_SHAPES,
	type CsvMapping,
	type ParsedStatement,
	parseCsv,
	parseMapped,
	parseOfx,
} from "./parse.ts";

/** Statements from files: exports read by code, PDFs and photos read by the model. */

export const FILE_SOURCE = "finance.file";

/** Writes one parsed statement into the ontology. Returns counts. */
export function applyStatement(
	ctx: Ctx,
	st: ParsedStatement,
	source: string,
	docId: string,
): { added: number; seen: number; account: string } {
	const account = upsertAccount(ctx, {
		institution: st.institution,
		name: st.accountName,
		type: st.type,
		currency: st.currency,
		mask: st.mask,
		source,
	});
	let added = 0;
	for (const t of st.txns) {
		const r = addTxn(
			ctx,
			{
				account,
				date: t.date,
				amount: t.amount,
				description: t.description,
				category: t.category ?? null,
				source,
				externalId: `${account.key}|${t.externalId}`,
				docId,
				...(t.pending ? { pending: true } : {}),
			},
			(m, d) => categorizeLocal(ctx, m, d),
		);
		if (r.isNew) added++;
	}
	if (st.balance) recordBalance(ctx, account, st.balance.value, st.balance.day);
	return { added, seen: st.txns.length, account: account.title ?? account.id };
}

function statementDates(st: ParsedStatement): string | null {
	return (
		st.txns
			.map((t) => t.date)
			.sort()
			.at(-1) ??
		st.balance?.day ??
		null
	);
}

/** Parses a statement file to a normalized statement, asking the model about an unknown CSV once. */
async function parseFile(ctx: Ctx, doc: Doc): Promise<ParsedStatement> {
	const text = readFileSync(doc.path, "utf8");
	const ext = extname(doc.filename).toLowerCase();
	if (ext === ".ofx" || ext === ".qfx") return parseOfx(text);
	const rows = parseCsv(text);
	const header = rows[0] ?? [];
	const shape = CSV_SHAPES.find((s) => s.match(header, doc.filename));
	if (shape) return shape.parse(rows, doc.filename);
	return parseMapped(rows, await csvMapping(ctx, rows, doc));
}

const Mapping = z.object({
	isTransactions: z
		.boolean()
		.describe("False when this CSV is not a list of bank, card, or brokerage transactions"),
	institution: z.string(),
	accountName: z.string(),
	type: z.enum(["checking", "savings", "credit", "brokerage", "cash", "other"]),
	currency: z.string().length(3),
	dateColumn: z.number().int(),
	dateOrder: z.enum(["YMD", "MDY", "DMY"]),
	descriptionColumn: z.number().int(),
	amountColumn: z.number().int().nullable(),
	debitColumn: z.number().int().nullable(),
	creditColumn: z.number().int().nullable(),
	outflowPositive: z.boolean(),
	headerRows: z.number().int().min(0).max(20),
});

async function csvMapping(ctx: Ctx, rows: string[][], doc: Doc): Promise<CsvMapping> {
	const signature = createHash("sha1")
		.update(JSON.stringify(rows.slice(0, 3).map((r) => r.length)) + (rows[0] ?? []).join("|"))
		.digest("hex")
		.slice(0, 16);
	const key = `finance.csvmap.${signature}`;
	const cached = ctx.kv.get<CsvMapping | "not-transactions" | null>(key, null);
	if (cached === "not-transactions") throw new Error(`${doc.filename} is not a transaction export`);
	if (cached) return cached;
	const m = await ctx.llm.json({
		name: "csv-mapping",
		system:
			"You map the columns of a bank, card, or brokerage CSV export. Column numbers start at 0. Count header rows before the first transaction row.",
		prompt: `Filename: ${doc.filename}\nOwner's note: ${doc.note ?? ""}\nFirst rows:\n${rows
			.slice(0, 12)
			.map((r, i) => `${i}: ${JSON.stringify(r)}`)
			.join("\n")}`,
		schema: Mapping,
		effort: "low",
	});
	if (!m.isTransactions) {
		ctx.kv.set(key, "not-transactions");
		throw new Error(`${doc.filename} is not a transaction export`);
	}
	const { isTransactions: _, ...mapping } = m;
	ctx.kv.set(key, mapping);
	return mapping;
}

function looksFinancial(doc: Doc): boolean {
	const ext = extname(doc.filename).toLowerCase();
	if (ext === ".ofx" || ext === ".qfx") return true;
	if (ext !== ".csv") return false;
	const head = readFileSync(doc.path, "utf8").slice(0, 2000);
	const header = parseCsv(head.split(/\r?\n/)[0] ?? "")[0] ?? [];
	if (CSV_SHAPES.some((s) => s.match(header, doc.filename))) return true;
	return /amount|debit|credit|balance|transaction|金額|支出|存入|提款/i.test(
		head.split(/\r?\n/)[0] ?? "",
	);
}

export function handlers(ctx: Ctx): FileHandler[] {
	return [
		{
			id: "finance.statement-file",
			match: looksFinancial,
			handle: async (doc) => {
				const st = await parseFile(ctx, doc);
				ctx.raw.put(FILE_SOURCE, "statement", doc.id, st);
				const r = applyStatement(ctx, st, FILE_SOURCE, doc.id);
				return {
					kind:
						st.type === "credit"
							? "card_statement"
							: st.type === "brokerage"
								? "brokerage_statement"
								: "bank_statement",
					domain: "finance",
					// "Apple" + "Apple Card" reads as one name; the institution is left out when the account name has it.
					title: `${st.accountName.startsWith(st.institution) ? st.accountName : `${st.institution} ${st.accountName}`} export`,
					summary: `${r.seen} transactions from ${r.account}, ${r.added} new.`,
					docDate: statementDates(st),
				};
			},
		},
	];
}

// ---------- model-read statements ----------

const StatementTxn = z.object({
	date: z.string().describe("YYYY-MM-DD"),
	description: z.string(),
	amount: z
		.number()
		.describe("Signed from the account holder's view: money out is negative, money in is positive"),
});

const Statement = z.object({
	institution: z.string().describe("Bank or card issuer, e.g. Chase, HSBC"),
	accountName: z.string(),
	mask: z.string().nullable().describe("Last 4 digits of the account or card number"),
	currency: z.string().length(3),
	periodStart: z.string().nullable(),
	periodEnd: z.string().nullable(),
	closingBalance: z
		.number()
		.nullable()
		.describe("Ending balance as printed. For a card, the new balance owed as a positive number"),
	transactions: z.array(StatementTxn),
});

const Brokerage = z.object({
	institution: z.string(),
	accountName: z.string(),
	mask: z.string().nullable(),
	currency: z.string().length(3),
	periodEnd: z.string().nullable(),
	totalValue: z.number().nullable(),
	holdings: z.array(
		z.object({
			symbol: z.string().nullable(),
			name: z.string(),
			quantity: z.number().nullable(),
			value: z.number(),
		}),
	),
	transactions: z.array(
		StatementTxn.extend({
			type: z.string().describe("buy, sell, dividend, interest, deposit, withdrawal, fee, other"),
		}),
	),
});

const Receipt = z.object({
	merchant: z.string(),
	date: z.string().nullable(),
	total: z.number().describe("Total paid, positive"),
	currency: z.string().length(3),
	items: z.array(z.object({ name: z.string(), amount: z.number().nullable() })),
	paymentMethod: z.string().nullable().describe("Card brand and last 4 digits if printed"),
	paidInCash: z.boolean().describe("True only when the receipt says it was paid in cash"),
});

function statementExtractor(
	ctx: Ctx,
	kind: "bank_statement" | "card_statement",
): Extractor<typeof Statement> {
	const credit = kind === "card_statement";
	return {
		kind,
		domain: "finance",
		description: credit
			? "A credit card statement (any issuer, any language)"
			: "A bank account statement: checking or savings, any bank, any language (Taiwanese bank statements included)",
		prompt: `List every transaction in the statement period. ${credit ? "On a card statement, purchases and fees are negative, payments and refunds positive." : "Withdrawals and debits are negative, deposits and credits positive."} Statements in Chinese: translate descriptions to short English while keeping merchant names. Use the currency printed on the statement (NT$ is TWD).`,
		schema: Statement,
		apply: async (doc, d) => {
			const st: ParsedStatement = {
				institution: d.institution,
				accountName: d.accountName,
				type: credit ? "credit" : /sav|儲蓄|定存/i.test(d.accountName) ? "savings" : "checking",
				currency: d.currency.toUpperCase(),
				mask: d.mask,
				balance:
					d.closingBalance !== null && d.periodEnd
						? { value: credit ? -Math.abs(d.closingBalance) : d.closingBalance, day: d.periodEnd }
						: null,
				txns: d.transactions.map((t, i) => ({
					...t,
					externalId: `${doc.sha256.slice(0, 12)}#${i}`,
				})),
			};
			const r = applyStatement(ctx, st, "finance.statement", doc.id);
			return `${d.institution} ${d.periodEnd ?? ""}: ${r.seen} transactions, ${r.added} new${st.balance ? `, balance ${st.balance.value} ${st.currency}` : ""}.`;
		},
	};
}

const BROKERAGE_TYPES: Record<string, string> = {
	buy: "Investments",
	sell: "Investments",
	dividend: "Income",
	interest: "Income",
	deposit: "Transfers",
	withdrawal: "Transfers",
	fee: "Fees & interest",
};

export function extractors(ctx: Ctx): Extractor[] {
	const brokerage: Extractor<typeof Brokerage> = {
		kind: "brokerage_statement",
		domain: "finance",
		description:
			"A brokerage or investment account statement (Robinhood, Schwab, Fidelity, Taiwanese securities)",
		prompt:
			"List holdings at period end and every cash transaction. Buys are negative cash, sells, dividends, and deposits positive.",
		schema: Brokerage,
		apply: async (doc, d) => {
			const account = upsertAccount(ctx, {
				institution: d.institution,
				name: d.accountName,
				type: "brokerage",
				currency: d.currency.toUpperCase(),
				mask: d.mask,
				source: "finance.statement",
				holdings: d.holdings,
				...(d.periodEnd ? { holdingsAsOf: d.periodEnd } : {}),
			});
			let added = 0;
			for (const [i, t] of d.transactions.entries()) {
				const r = addTxn(
					ctx,
					{
						account,
						date: t.date,
						amount: t.amount,
						description: t.description,
						category: BROKERAGE_TYPES[t.type] ?? null,
						source: "finance.statement",
						externalId: `${doc.sha256.slice(0, 12)}#${i}`,
						docId: doc.id,
					},
					(m, desc) => categorizeLocal(ctx, m, desc),
				);
				if (r.isNew) added++;
			}
			if (d.totalValue !== null && d.periodEnd)
				recordBalance(ctx, account, d.totalValue, d.periodEnd);
			return `${d.institution} brokerage ${d.periodEnd ?? ""}: value ${d.totalValue ?? "unknown"} ${d.currency}, ${d.holdings.length} holdings, ${added} new transactions.`;
		},
	};
	const receipt: Extractor<typeof Receipt> = {
		kind: "receipt",
		domain: "finance",
		description:
			"A purchase receipt or invoice (photo or PDF), including Taiwanese uniform invoices (統一發票)",
		prompt: "Read the merchant, date, total, currency, and line items. NT$ is TWD.",
		schema: Receipt,
		apply: async (doc, d) => applyReceipt(ctx, doc, d),
	};
	return [
		statementExtractor(ctx, "bank_statement"),
		statementExtractor(ctx, "card_statement"),
		brokerage,
		receipt,
	];
}

interface ReceiptProps {
	merchant: string;
	date: string;
	amount: number;
	currency: string;
	docId: string;
	matchedTxn: string | null;
	[k: string]: unknown;
}

/** The transaction a receipt paid for: same currency and amount, dated a few days around it. */
function receiptMatch(
	ctx: Ctx,
	r: { date: string; amount: number; currency: string },
): Txn | undefined {
	return txnRows(
		ctx,
		"json_extract(props, '$.date') BETWEEN ? AND ? AND json_extract(props, '$.currency') = ? AND ABS(json_extract(props, '$.amount') - ?) < 0.01 AND json_extract(props, '$.receiptDoc') IS NULL",
		addDays(r.date, -3),
		addDays(r.date, 5),
		r.currency,
		r.amount,
	)[0];
}

function attachReceipt(ctx: Ctx, txn: Txn, docId: string): void {
	ctx.onto.upsert<TxnProps>({
		type: "txn",
		key: txn.key,
		props: { ...txn.props, receiptDoc: docId },
		source: txn.source,
	});
}

/**
 * Attaches a receipt to the transaction it paid for. A receipt paid in cash is a cash transaction.
 * Any other receipt with no transaction yet (an emailed receipt for a card charge whose statement has
 * not arrived) waits as a `receipt` entity and is matched later, so the charge is never counted twice.
 */
function applyReceipt(ctx: Ctx, doc: Doc, d: z.infer<typeof Receipt>): string {
	const day = d.date ?? doc.createdAt.slice(0, 10);
	const amount = -Math.abs(d.total);
	const currency = d.currency.toUpperCase();
	const match = receiptMatch(ctx, { date: day, amount, currency });
	if (match) {
		attachReceipt(ctx, match, doc.id);
		return `Receipt from ${d.merchant}, ${d.total} ${d.currency}, matched to the ${match.props.date} transaction.`;
	}
	if (!d.paidInCash) {
		ctx.onto.upsert<ReceiptProps>({
			type: "receipt",
			key: doc.sha256.slice(0, 16),
			title: d.merchant,
			props: { merchant: d.merchant, date: day, amount, currency, docId: doc.id, matchedTxn: null },
			source: "finance.receipt",
		});
		return `Receipt from ${d.merchant}, ${d.total} ${d.currency}; kept until its card or bank transaction arrives.`;
	}
	const cashType: AccountType = "cash";
	const account = upsertAccount(ctx, {
		key: `cash-${currency.toLowerCase()}`,
		institution: "Cash",
		name: currency,
		type: cashType,
		currency,
		mask: null,
		source: "finance.receipt",
	});
	addTxn(
		ctx,
		{
			account,
			date: day,
			amount,
			description: d.merchant,
			source: "finance.receipt",
			externalId: doc.sha256.slice(0, 16),
			docId: doc.id,
		},
		(m, desc) => categorizeLocal(ctx, m, desc),
	);
	return `Receipt from ${d.merchant}, ${d.total} ${d.currency}, recorded as a cash purchase.`;
}

/** Matches waiting receipts to transactions that have since arrived. Returns how many matched. */
export function matchReceipts(ctx: Ctx): number {
	let n = 0;
	for (const r of ctx.onto.list<ReceiptProps>("receipt", { where: { "$.matchedTxn": null } })) {
		const txn = receiptMatch(ctx, r.props);
		if (!txn) continue;
		attachReceipt(ctx, txn, r.props.docId);
		ctx.onto.upsert<ReceiptProps>({
			type: "receipt",
			key: r.key,
			props: { ...r.props, matchedTxn: txn.id },
			source: r.source,
		});
		n++;
	}
	return n;
}

export const EXTRACT_KINDS = ["bank_statement", "card_statement", "brokerage_statement", "receipt"];
