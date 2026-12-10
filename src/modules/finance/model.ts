import { createHash } from "node:crypto";
import type { Ctx } from "../../core/context.ts";
import { all, type Param } from "../../core/db.ts";
import { convert } from "../../core/money.ts";
import { type Entity, entityId, noonOf } from "../../core/ontology.ts";
import { addDays, monthStart } from "../../core/time.ts";

/**
 * Finance ontology:
 * - `account:<key>`: institution, name, type, currency, mask.
 * - `txn:<key>`: one transaction, linked `in` its account. `amount` is signed: negative is money out.
 * - `budget:<category slug>`, `subscription:<merchant slug>`, `report:<YYYY-MM>`.
 * - observations: `balance` (entity_id = account, source `finance:<account id>`, signed: a debt is
 *   negative), `fx.<CUR>` (units of CUR per 1 USD), `networth` (home currency).
 */

export const CATEGORIES = [
	"Groceries",
	"Dining",
	"Coffee",
	"Transport",
	"Rides",
	"Travel",
	"Rent & housing",
	"Utilities",
	"Phone & internet",
	"Subscriptions",
	"Shopping",
	"Health",
	"Fitness",
	"Entertainment",
	"Education",
	"Gifts & donations",
	"Fees & interest",
	"Taxes",
	"Income",
	"Transfers",
	"Investments",
	"Other",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** Categories that are not spending: money moving between the owner's own pockets, or earned. */
export const NOT_SPENDING = new Set<string>(["Income", "Transfers", "Investments"]);

export type AccountType = "checking" | "savings" | "credit" | "brokerage" | "cash" | "other";

export interface AccountProps extends Record<string, unknown> {
	institution: string;
	name: string;
	type: AccountType;
	currency: string;
	mask: string | null;
	/** Two-letter country of the institution; drives foreign-account rules. */
	country: string;
	source: string;
	simplefinId?: string;
	holdings?: { symbol: string | null; name: string; quantity: number | null; value: number }[];
	holdingsAsOf?: string;
}

export interface TxnProps extends Record<string, unknown> {
	date: string;
	amount: number;
	currency: string;
	amountHome: number | null;
	merchant: string;
	description: string;
	category: string | null;
	categorySource: "owner" | "rule" | "auto" | "llm" | "source" | null;
	account: string;
	pending: boolean;
	transfer: boolean;
	source: string;
	externalId: string;
	receiptDoc?: string;
	docId?: string;
}

export type Txn = Entity<TxnProps>;
export type Account = Entity<AccountProps>;

export function slug(s: string): string {
	return (
		s
			.toLowerCase()
			.normalize("NFKD")
			.replace(/[^\p{L}\p{N}]+/gu, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 60) || "x"
	);
}

/** "SQ *BLUE BOTTLE COFFEE 1234 SAN FRAN" -> "Blue Bottle Coffee". Stable, so rules key on it. */
export function normalizeMerchant(raw: string): string {
	let s = raw
		.replace(/^(sq \*|sq\*|tst\* ?|sp \*|sp\*|pp\*|paypal \*|py \*|ck\*|dd \*|in \*)/i, "")
		.replace(
			/\b(pos|debit|purchase|card|visa|recurring|payment to|ach|web|id:?\s*\S+|ppd|ccd)\b/gi,
			" ",
		)
		.replace(/#?\d{3,}.*$/, "")
		.replace(/\s+\d{2}\/\d{2}.*$/, "")
		.replace(/\b[A-Z]{2}\s*$/, "")
		.replace(/[*#]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!s) s = raw.trim();
	return s
		.toLowerCase()
		.split(" ")
		.map((w) =>
			w.length <= 2 && /^[a-z]+$/.test(w) && w !== "of"
				? w.toUpperCase()
				: w[0]?.toUpperCase() + w.slice(1),
		)
		.join(" ")
		.slice(0, 60);
}

export function txnKey(source: string, externalId: string): string {
	return createHash("sha1").update(`${source}|${externalId}`).digest("hex").slice(0, 16);
}

export function txnRows(ctx: Ctx, where: string, ...params: Param[]): Txn[] {
	return all<{ id: string }>(
		ctx.db,
		`SELECT id FROM entity WHERE type = 'txn' AND ${where} ORDER BY json_extract(props, '$.date') DESC`,
		...params,
	).map((r) => ctx.onto.get<TxnProps>(r.id) as Txn);
}

export function txnsBetween(ctx: Ctx, from: string, to: string): Txn[] {
	return txnRows(ctx, "json_extract(props, '$.date') BETWEEN ? AND ?", from, to);
}

export function accounts(ctx: Ctx): Account[] {
	return ctx.onto.list<AccountProps>("account", { orderBy: "title", desc: false });
}

// ---------- currency ----------

export function toHome(ctx: Ctx, amount: number, currency: string, day: string): number | null {
	return convert(ctx.db, amount, currency, ctx.cfg.owner.homeCurrency, day);
}

/** Fills `amountHome` on transactions recorded before a rate for their currency was known. */
export function backfillHome(ctx: Ctx): number {
	let n = 0;
	for (const t of txnRows(ctx, "json_extract(props, '$.amountHome') IS NULL")) {
		const v = toHome(ctx, t.props.amount, t.props.currency, t.props.date);
		if (v === null) continue;
		ctx.onto.upsert({
			type: "txn",
			key: t.key,
			props: { ...t.props, amountHome: v },
			source: t.source,
		});
		n++;
	}
	return n;
}

// ---------- accounts and transactions ----------

export interface AccountInput {
	key?: string;
	institution: string;
	name: string;
	type: AccountType;
	currency: string;
	mask: string | null;
	country?: string;
	source: string;
	simplefinId?: string;
	holdings?: AccountProps["holdings"];
	holdingsAsOf?: string;
}

export function upsertAccount(ctx: Ctx, input: AccountInput): Account {
	const key = input.key ?? `${slug(input.institution)}-${input.mask ?? slug(input.name)}`;
	const existing = ctx.onto.get<AccountProps>(entityId("account", key));
	const { key: _, ...rest } = input;
	const props: AccountProps = {
		...existing?.props,
		...rest,
		country: input.country ?? guessCountry(input.institution, input.currency),
	};
	return ctx.onto.upsert<AccountProps>({
		type: "account",
		key,
		title: `${input.institution} ${input.name}${input.mask ? ` ·${input.mask}` : ""}`,
		props,
		source: "finance",
	});
}

function guessCountry(institution: string, currency: string): string {
	if (
		/fubon|富邦|cathay|國泰|ctbc|中信|esun|玉山|taishin|台新|post|郵局/i.test(institution) ||
		currency === "TWD"
	)
		return "TW";
	return currency === "USD" ? "US" : currency.slice(0, 2);
}

export function recordBalance(ctx: Ctx, account: Account, value: number, day: string): void {
	ctx.onto.observe({
		metric: "balance",
		at: noonOf(day, ctx.cfg.owner.timezone),
		value,
		unit: account.props.currency,
		entityId: account.id,
		source: `finance:${account.id}`,
		meta: { home: toHome(ctx, value, account.props.currency, day) },
	});
}

export interface NewTxn {
	account: Account;
	date: string;
	amount: number;
	currency?: string;
	description: string;
	merchant?: string;
	category?: string | null;
	categorySource?: TxnProps["categorySource"];
	pending?: boolean;
	transfer?: boolean;
	source: string;
	externalId: string;
	docId?: string;
}

/** Words two merchant strings share, ignoring short noise words. */
function sameMerchant(a: string, b: string): boolean {
	const words = (s: string) =>
		new Set(
			s
				.toLowerCase()
				.split(/[^\p{L}\p{N}]+/u)
				.filter((w) => w.length >= 3),
		);
	const wa = words(a);
	const wb = words(b);
	if (wa.size === 0 || wb.size === 0) return true;
	for (const w of wa) if (wb.has(w)) return true;
	return false;
}

/**
 * The same transaction seen by another source: same institution, same signed amount and currency,
 * posted within two days, with a merchant that shares a word (or no merchant to compare).
 */
export function findDuplicate(ctx: Ctx, t: NewTxn): Txn | undefined {
	const candidates = txnRows(
		ctx,
		`json_extract(props, '$.date') BETWEEN ? AND ? AND json_extract(props, '$.amount') = ?
		 AND json_extract(props, '$.currency') = ? AND json_extract(props, '$.source') != ?`,
		addDays(t.date, -2),
		addDays(t.date, 2),
		t.amount,
		t.currency ?? t.account.props.currency,
		t.source,
	);
	const inst = slug(t.account.props.institution);
	return candidates.find((c) => {
		const acct = ctx.onto.get<AccountProps>(c.props.account);
		const sameAccount =
			c.props.account === t.account.id || (acct && slug(acct.props.institution) === inst);
		return sameAccount && sameMerchant(c.props.description, t.description);
	});
}

/** Stores a transaction unless another source already has it. Returns it and whether it is new. */
export function addTxn(
	ctx: Ctx,
	t: NewTxn,
	categorize: (
		merchant: string,
		description: string,
	) => { category: string | null; source: TxnProps["categorySource"]; transfer: boolean },
): { txn: Txn; isNew: boolean } {
	const key = txnKey(t.source, t.externalId);
	const existing = ctx.onto.get<TxnProps>(entityId("txn", key));
	if (!existing) {
		const dup = findDuplicate(ctx, t);
		if (dup) return { txn: dup, isNew: false };
	}
	const currency = t.currency ?? t.account.props.currency;
	const merchant = t.merchant ?? normalizeMerchant(t.description);
	const auto = categorize(merchant, t.description);
	// An owner's correction always survives a re-import of the same transaction.
	const keepOwner = existing?.props.categorySource === "owner";
	const category = keepOwner ? (existing?.props.category ?? null) : (t.category ?? auto.category);
	const props: TxnProps = {
		date: t.date,
		amount: t.amount,
		currency,
		amountHome: toHome(ctx, t.amount, currency, t.date),
		merchant,
		description: t.description,
		category,
		categorySource: keepOwner ? "owner" : t.category ? (t.categorySource ?? "source") : auto.source,
		account: t.account.id,
		pending: t.pending ?? false,
		transfer: keepOwner ? (existing?.props.transfer ?? false) : (t.transfer ?? auto.transfer),
		source: t.source,
		externalId: t.externalId,
		...(existing?.props.receiptDoc ? { receiptDoc: existing.props.receiptDoc } : {}),
		...(t.docId ? { docId: t.docId } : {}),
	};
	if (props.transfer) props.category = "Transfers";
	const txn = ctx.onto.upsert<TxnProps>({
		type: "txn",
		key,
		title: merchant,
		props,
		source: t.source,
	});
	ctx.onto.link(txn.id, "in", t.account.id);
	if (!props.pending) dropSettledPending(ctx, txn);
	return { txn, isNew: !existing };
}

/**
 * A bank reports a charge twice: pending, then posted under a new id. Once the posted one
 * arrives, pending ones on the same account with the same amount within five days are removed.
 */
function dropSettledPending(ctx: Ctx, posted: Txn): void {
	const stale = txnRows(
		ctx,
		`json_extract(props, '$.pending') = 1 AND json_extract(props, '$.account') = ?
		 AND json_extract(props, '$.amount') = ? AND json_extract(props, '$.date') BETWEEN ? AND ? AND id != ?`,
		posted.props.account,
		posted.props.amount,
		addDays(posted.props.date, -5),
		addDays(posted.props.date, 5),
		posted.id,
	);
	for (const p of stale) ctx.onto.remove(p.id);
}

// ---------- periods ----------

export function monthOf(day: string): string {
	return day.slice(0, 7);
}

export function monthRange(month: string): { from: string; to: string } {
	const from = `${month}-01`;
	return { from, to: addDays(monthStart(from, 1), -1) };
}

export function daysInMonth(month: string): number {
	return Number(monthRange(month).to.slice(8, 10));
}

export function prevMonth(month: string, n = 1): string {
	return monthStart(`${month}-01`, -n).slice(0, 7);
}
