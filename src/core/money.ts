import { type Db, one } from "./db.ts";

/**
 * Exchange rates are observations `fx.<CUR>`: units of CUR per 1 USD on a day. Any module may write
 * them; every module converts through these two functions.
 */

/** Units of `currency` per 1 USD on or before `day`; the earliest known rate when none is older. */
export function usdRate(db: Db, currency: string, day: string): number | null {
	if (currency === "USD") return 1;
	const metric = `fx.${currency}`;
	const r =
		one<{ value: number }>(
			db,
			"SELECT value FROM observation WHERE metric = ? AND day <= ? ORDER BY day DESC LIMIT 1",
			metric,
			day,
		) ??
		one<{ value: number }>(
			db,
			"SELECT value FROM observation WHERE metric = ? ORDER BY day ASC LIMIT 1",
			metric,
		);
	return r?.value ?? null;
}

/** Converts an amount between currencies at the rates of `day`, to the cent; null without a rate. */
export function convert(
	db: Db,
	amount: number,
	from: string,
	to: string,
	day: string,
): number | null {
	if (from === to) return amount;
	const a = usdRate(db, from, day);
	const b = usdRate(db, to, day);
	if (!a || !b) return null;
	return Math.round((amount / a) * b * 100) / 100;
}
