import type { AccountType } from "./model.ts";

/** Parsers for bank exports. Pure functions: text in, normalized statements out. */

export interface ParsedTxn {
	date: string;
	amount: number;
	description: string;
	externalId: string;
	category?: string | null;
	pending?: boolean;
}

export interface ParsedStatement {
	institution: string;
	accountName: string;
	type: AccountType;
	currency: string;
	mask: string | null;
	balance: { value: number; day: string } | null;
	txns: ParsedTxn[];
}

// ---------- OFX / QFX ----------

function tag(block: string, name: string): string | null {
	const m = new RegExp(`<${name}>([^<\\r\\n]*)`, "i").exec(block);
	return m?.[1]?.trim() || null;
}

function ofxDate(s: string | null): string {
	if (!s || !/^\d{8}/.test(s)) throw new Error(`bad OFX date ${s}`);
	return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/** OFX 1.x (SGML, unclosed tags) and 2.x (XML) bank and credit card statements. */
export function parseOfx(text: string): ParsedStatement {
	const isCard = /<CCSTMTRS>/i.test(text);
	const acctType = (tag(text, "ACCTTYPE") ?? "").toUpperCase();
	const acctId = tag(text, "ACCTID") ?? "";
	const blocks = text.split(/<STMTTRN>/i).slice(1);
	const txns = blocks.map((b, i) => {
		const body = b.split(/<\/BANKTRANLIST>/i)[0] ?? b;
		const amount = Number((tag(body, "TRNAMT") ?? "").replace(",", "."));
		if (!Number.isFinite(amount)) throw new Error(`bad OFX amount in transaction ${i + 1}`);
		const name = tag(body, "NAME") ?? "";
		const memo = tag(body, "MEMO") ?? "";
		const date = ofxDate(tag(body, "DTPOSTED"));
		return {
			date,
			amount,
			description:
				[name, memo].filter(Boolean).join(" ").replace(/&amp;/g, "&").trim() || "Unknown",
			externalId: tag(body, "FITID") ?? `${date}|${amount}|${name}`,
		};
	});
	const balAmt = tag(text.split(/<LEDGERBAL>/i)[1] ?? "", "BALAMT");
	const balDate = tag(text.split(/<LEDGERBAL>/i)[1] ?? "", "DTASOF");
	const org = tag(text, "ORG") ?? "Bank";
	return {
		institution: org,
		accountName: isCard
			? "Card"
			: acctType
				? acctType[0] + acctType.slice(1).toLowerCase()
				: "Account",
		type: isCard ? "credit" : acctType === "SAVINGS" ? "savings" : "checking",
		currency: tag(text, "CURDEF") ?? "USD",
		mask: acctId ? acctId.slice(-4) : null,
		balance: balAmt && balDate ? { value: Number(balAmt), day: ofxDate(balDate) } : null,
		txns,
	};
}

// ---------- CSV ----------

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let quoted = false;
	const s = text.replace(/^﻿/, "");
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (quoted) {
			if (c === '"' && s[i + 1] === '"') {
				field += '"';
				i++;
			} else if (c === '"') quoted = false;
			else field += c;
		} else if (c === '"') quoted = true;
		else if (c === ",") {
			row.push(field);
			field = "";
		} else if (c === "\n" || c === "\r") {
			if (c === "\r" && s[i + 1] === "\n") i++;
			row.push(field);
			if (row.some((f) => f.trim() !== "")) rows.push(row);
			row = [];
			field = "";
		} else field += c;
	}
	row.push(field);
	if (row.some((f) => f.trim() !== "")) rows.push(row);
	return rows;
}

/** "$1,234.56", "(100.00)", "-12" -> number. */
export function money(s: string): number {
	const t = s.trim();
	const neg = /^\(.*\)$/.test(t) || t.startsWith("-");
	const n = Number(t.replace(/[^\d.]/g, ""));
	if (!Number.isFinite(n) || t.replace(/[^\d]/g, "") === "") throw new Error(`bad amount "${s}"`);
	return neg ? -n : n;
}

/** MM/DD/YYYY, M/D/YY, YYYY-MM-DD, YYYY/MM/DD -> YYYY-MM-DD. */
export function usDate(s: string): string {
	const t = s.trim();
	let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(t);
	if (m) return `${m[1]}-${m[2]?.padStart(2, "0")}-${m[3]?.padStart(2, "0")}`;
	m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(t);
	if (!m) throw new Error(`bad date "${s}"`);
	const y = (m[3] ?? "").length === 2 ? `20${m[3]}` : m[3];
	return `${y}-${m[1]?.padStart(2, "0")}-${m[2]?.padStart(2, "0")}`;
}

export interface CsvShape {
	id: string;
	match: (header: string[], filename: string) => boolean;
	parse: (rows: string[][], filename: string) => ParsedStatement;
}

const h = (header: string[]) => header.map((x) => x.trim().toLowerCase());
const col = (header: string[], name: string): number => {
	const i = h(header).indexOf(name.toLowerCase());
	if (i < 0) throw new Error(`CSV has no column "${name}"`);
	return i;
};
const cell = (r: string[], i: number) => r[i] ?? "";
const rowId = (r: string[], n: number) => `${r.join("|")}#${n}`;

/** Gives repeated identical rows (two equal coffees on one day) distinct ids. */
function withIds(
	rows: string[][],
	make: (r: string[], id: string) => ParsedTxn | null,
): ParsedTxn[] {
	const seen = new Map<string, number>();
	const out: ParsedTxn[] = [];
	for (const r of rows) {
		const base = r.join("|");
		const n = (seen.get(base) ?? 0) + 1;
		seen.set(base, n);
		const t = make(r, rowId(r, n));
		if (t) out.push(t);
	}
	return out;
}

export const CSV_SHAPES: CsvShape[] = [
	{
		id: "apple-card",
		match: (hd) => h(hd).includes("clearing date") && h(hd).includes("amount (usd)"),
		parse: (rows) => {
			const [hd = [], ...body] = rows;
			const d = col(hd, "transaction date");
			const desc = col(hd, "description");
			const merch = col(hd, "merchant");
			const amt = col(hd, "amount (usd)");
			const type = col(hd, "type");
			return {
				institution: "Apple",
				accountName: "Apple Card",
				type: "credit",
				currency: "USD",
				mask: null,
				balance: null,
				// Apple Card lists purchases as positive and payments as negative.
				txns: withIds(body, (r, id) => ({
					date: usDate(cell(r, d)),
					amount: -money(cell(r, amt)),
					description: cell(r, merch) || cell(r, desc),
					externalId: id,
					...(/payment/i.test(cell(r, type)) ? { category: "Transfers" } : {}),
				})),
			};
		},
	},
	{
		id: "chase-card",
		match: (hd) =>
			h(hd).includes("post date") && h(hd).includes("transaction date") && h(hd).includes("amount"),
		parse: (rows, filename) => {
			const [hd = [], ...body] = rows;
			const d = col(hd, "transaction date");
			const desc = col(hd, "description");
			const amt = col(hd, "amount");
			return {
				institution: "Chase",
				accountName: "Card",
				type: "credit",
				currency: "USD",
				mask: /chase(\d{4})/i.exec(filename)?.[1] ?? null,
				balance: null,
				txns: withIds(body, (r, id) => ({
					date: usDate(cell(r, d)),
					amount: money(cell(r, amt)),
					description: cell(r, desc),
					externalId: id,
				})),
			};
		},
	},
	{
		id: "chase-bank",
		match: (hd) => h(hd).includes("posting date") && h(hd).includes("details"),
		parse: (rows, filename) => {
			const [hd = [], ...body] = rows;
			const d = col(hd, "posting date");
			const desc = col(hd, "description");
			const amt = col(hd, "amount");
			const bal = h(hd).indexOf("balance");
			const first = body[0];
			const balance =
				first && bal >= 0 && cell(first, bal).trim()
					? { value: money(cell(first, bal)), day: usDate(cell(first, d)) }
					: null;
			return {
				institution: "Chase",
				accountName: "Checking",
				type: "checking",
				currency: "USD",
				mask: /chase(\d{4})/i.exec(filename)?.[1] ?? null,
				balance,
				txns: withIds(body, (r, id) => ({
					date: usDate(cell(r, d)),
					amount: money(cell(r, amt)),
					description: cell(r, desc),
					externalId: id,
				})),
			};
		},
	},
	{
		id: "robinhood",
		match: (hd) => h(hd).includes("trans code") && h(hd).includes("instrument"),
		parse: (rows) => {
			const [hd = [], ...body] = rows;
			const d = col(hd, "activity date");
			const inst = col(hd, "instrument");
			const desc = col(hd, "description");
			const code = col(hd, "trans code");
			const amt = col(hd, "amount");
			const category = (c: string) =>
				/^(buy|sell|bto|stc|sto|btc|oexp|oasgn|spl|sxch)$/i.test(c)
					? "Investments"
					: /^(ach|xent|gold|wire|rtp)$/i.test(c)
						? "Transfers"
						: /^(cdiv|int|mdiv|div|slip|rew)$/i.test(c)
							? "Income"
							: /^(dtax|gmpc|afee|dfee|mint)$/i.test(c)
								? "Fees & interest"
								: null;
			return {
				institution: "Robinhood",
				accountName: "Brokerage",
				type: "brokerage",
				currency: "USD",
				mask: null,
				balance: null,
				txns: withIds(body, (r, id) => {
					// Robinhood ends the file with a disclaimer row that has no date.
					if (!/\d/.test(cell(r, d)) || !cell(r, amt).trim()) return null;
					return {
						date: usDate(cell(r, d)),
						amount: money(cell(r, amt)),
						description: [cell(r, inst), cell(r, code), cell(r, desc).split("\n")[0]]
							.filter(Boolean)
							.join(" "),
						externalId: id,
						category: category(cell(r, code).trim()),
					};
				}),
			};
		},
	},
	{
		id: "wells-fargo",
		// Wells Fargo exports have no header: "date","amount","*","","description".
		match: (hd) =>
			hd.length === 5 &&
			/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(hd[0]?.trim() ?? "") &&
			/^-?\d/.test(hd[1]?.trim() ?? ""),
		parse: (rows, filename) => ({
			institution: "Wells Fargo",
			accountName: /sav/i.test(filename)
				? "Savings"
				: /credit|card/i.test(filename)
					? "Card"
					: "Checking",
			type: /sav/i.test(filename)
				? "savings"
				: /credit|card/i.test(filename)
					? "credit"
					: "checking",
			currency: "USD",
			mask: null,
			balance: null,
			txns: withIds(rows, (r, id) => ({
				date: usDate(cell(r, 0)),
				amount: money(cell(r, 1)),
				description: cell(r, 4),
				externalId: id,
			})),
		}),
	},
];

/** How an unknown CSV's columns map, as decided once per header by the model. */
export interface CsvMapping {
	institution: string;
	accountName: string;
	type: AccountType;
	currency: string;
	dateColumn: number;
	dateOrder: "YMD" | "MDY" | "DMY";
	descriptionColumn: number;
	amountColumn: number | null;
	debitColumn: number | null;
	creditColumn: number | null;
	/** True when money out appears as a positive number in `amountColumn`. */
	outflowPositive: boolean;
	headerRows: number;
}

function mappedDate(s: string, order: CsvMapping["dateOrder"]): string {
	const parts = s
		.trim()
		.split(/[-/.\s年月日]+/)
		.filter(Boolean);
	const [a = "", b = "", c = ""] = parts;
	const [y, m, d] = order === "YMD" ? [a, b, c] : order === "MDY" ? [c, a, b] : [c, b, a];
	// Taiwan's ROC calendar years (e.g. 115) are 1911 less than the common era.
	const year = y.length === 3 ? String(Number(y) + 1911) : y.length === 2 ? `20${y}` : y;
	if (!/^\d{4}$/.test(year) || !m || !d) throw new Error(`bad date "${s}"`);
	return `${year}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

export function parseMapped(rows: string[][], map: CsvMapping): ParsedStatement {
	const body = rows.slice(map.headerRows);
	return {
		institution: map.institution,
		accountName: map.accountName,
		type: map.type,
		currency: map.currency,
		mask: null,
		balance: null,
		txns: withIds(body, (r, id) => {
			const raw = cell(r, map.dateColumn);
			if (!/\d/.test(raw)) return null;
			let amount: number;
			if (map.amountColumn !== null) {
				const v = cell(r, map.amountColumn);
				if (!v.trim()) return null;
				amount = money(v) * (map.outflowPositive ? -1 : 1);
			} else {
				const debit =
					map.debitColumn !== null && cell(r, map.debitColumn).trim()
						? Math.abs(money(cell(r, map.debitColumn)))
						: 0;
				const credit =
					map.creditColumn !== null && cell(r, map.creditColumn).trim()
						? Math.abs(money(cell(r, map.creditColumn)))
						: 0;
				if (!debit && !credit) return null;
				amount = credit - debit;
			}
			return {
				date: mappedDate(raw, map.dateOrder),
				amount,
				description: cell(r, map.descriptionColumn).trim() || "Unknown",
				externalId: id,
			};
		}),
	};
}
