import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { secret, setSecret } from "../../core/env.ts";
import { noonOf } from "../../core/ontology.ts";
import { localDay } from "../../core/time.ts";
import { categorizeLocal } from "./categorize.ts";
import { accounts, addTxn, backfillHome, recordBalance, upsertAccount } from "./model.ts";

/**
 * SimpleFIN Bridge (https://www.simplefin.org/protocol.html): one read-only feed for the owner's
 * US banks and cards. A setup token is the base64 of a claim URL; claiming it once returns an
 * access URL with credentials, kept in `.env` as SIMPLEFIN_ACCESS_URL.
 */

export const SIMPLEFIN_SOURCE = "finance.simplefin";

export async function claimSimplefin(setupToken: string): Promise<string> {
	const claimUrl = Buffer.from(setupToken.trim(), "base64").toString("utf8");
	if (!/^https:\/\//.test(claimUrl)) throw new Error("that is not a SimpleFIN setup token");
	const res = await fetch(claimUrl, {
		method: "POST",
		headers: { "content-length": "0" },
		signal: AbortSignal.timeout(30_000),
	});
	if (!res.ok)
		throw new Error(
			`SimpleFIN claim failed ${res.status}: ${await res.text()} (a setup token works once)`,
		);
	const access = (await res.text()).trim();
	if (!/^https:\/\/[^:]+:[^@]+@/.test(access))
		throw new Error("SimpleFIN returned an unexpected access URL");
	setSecret("SIMPLEFIN_ACCESS_URL", access);
	return access.replace(/\/\/[^@]+@/, "//");
}

const SfTxn = z.object({
	id: z.string(),
	posted: z.number(),
	amount: z.string(),
	description: z.string(),
	payee: z.string().optional(),
	memo: z.string().optional(),
	transacted_at: z.number().optional(),
	pending: z.boolean().optional(),
});
const SfAccount = z.object({
	org: z.object({ name: z.string().optional(), domain: z.string().optional() }).passthrough(),
	id: z.string(),
	name: z.string(),
	currency: z.string(),
	balance: z.string(),
	"balance-date": z.number(),
	transactions: z.array(SfTxn).optional(),
	holdings: z.array(z.record(z.string(), z.unknown())).optional(),
});
const SfResponse = z.object({ errors: z.array(z.string()), accounts: z.array(SfAccount) });

const LAST_SYNC = "finance.simplefin.lastSync";

export async function syncSimplefin(ctx: Ctx): Promise<string> {
	const access = secret("SIMPLEFIN_ACCESS_URL");
	if (!access) throw new Error("SIMPLEFIN_ACCESS_URL is not set");
	const url = new URL(access);
	const auth = Buffer.from(
		`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
	).toString("base64");
	url.username = "";
	url.password = "";
	const last = ctx.kv.get<number>(LAST_SYNC, 0);
	// The bridge serves at most about 90 days per request; overlap ten days to catch late postings.
	const start = Math.floor((last ? last - 10 * 86_400_000 : Date.now() - 89 * 86_400_000) / 1000);
	const res = await fetch(
		`${url.toString().replace(/\/$/, "")}/accounts?start-date=${start}&pending=1`,
		{
			headers: { authorization: `Basic ${auth}` },
			signal: AbortSignal.timeout(120_000),
		},
	);
	if (res.status === 403)
		throw new Error("SimpleFIN refused the access URL (403); connect again with a new setup token");
	if (!res.ok) throw new Error(`SimpleFIN ${res.status}: ${(await res.text()).slice(0, 300)}`);
	const body = SfResponse.parse(await res.json());
	ctx.raw.put(SIMPLEFIN_SOURCE, "accounts", new Date().toISOString(), body);
	const r = applySimplefin(ctx, body);
	ctx.kv.set(LAST_SYNC, Date.now());
	ctx.kv.set("finance.simplefin.errors", body.errors);
	return `${r.accounts} accounts, ${r.added} new transactions${body.errors.length ? `; bridge says: ${body.errors.join("; ")}` : ""}`;
}

/** Writes one SimpleFIN response into the ontology. Used by sync and by rebuild. */
export function applySimplefin(ctx: Ctx, payload: unknown): { accounts: number; added: number } {
	const body = SfResponse.parse(payload);
	const tz = ctx.cfg.owner.timezone;
	let added = 0;
	for (const a of body.accounts) {
		const currency = /^[A-Z]{3}$/.test(a.currency) ? a.currency : "USD";
		const mask = /(\d{4})\)?\s*$/.exec(a.name)?.[1] ?? null;
		const type = /credit|card|visa|mastercard|amex|sapphire|freedom/i.test(a.name)
			? "credit"
			: /sav/i.test(a.name)
				? "savings"
				: /brokerage|invest|robinhood|individual/i.test(`${a.name} ${a.org.name ?? ""}`)
					? "brokerage"
					: "checking";
		const institution = a.org.name ?? a.org.domain ?? "Bank";
		const existing = accounts(ctx).find((x) => x.props.simplefinId === a.id);
		const account = upsertAccount(ctx, {
			...(existing ? { key: existing.key } : {}),
			institution,
			name: a.name.replace(/\s*\(?\d{4}\)?\s*$/, "") || a.name,
			type,
			currency,
			mask,
			source: SIMPLEFIN_SOURCE,
			simplefinId: a.id,
		});
		recordBalance(
			ctx,
			account,
			Number(a.balance),
			localDay(new Date(a["balance-date"] * 1000), tz),
		);
		for (const t of a.transactions ?? []) {
			const when = new Date((t.transacted_at || t.posted) * 1000);
			const r = addTxn(
				ctx,
				{
					account,
					date: localDay(when, tz),
					amount: Number(t.amount),
					description: t.payee || t.description,
					source: SIMPLEFIN_SOURCE,
					externalId: `${a.id}|${t.id}`,
					pending: t.pending ?? false,
				},
				(m, d) => categorizeLocal(ctx, m, `${d} ${t.memo ?? ""}`),
			);
			if (r.isNew) added++;
		}
	}
	return { accounts: body.accounts.length, added };
}

// ---------- exchange rates ----------

const Fx = z.object({
	result: z.literal("success"),
	time_last_update_unix: z.number(),
	rates: z.record(z.string(), z.number()),
});

/** Currencies the system tracks a rate for: the home currency, every account's, and common ones. */
function trackedCurrencies(ctx: Ctx): Set<string> {
	const set = new Set(["USD", "TWD", "EUR", "JPY", ctx.cfg.owner.homeCurrency]);
	for (const a of accounts(ctx)) set.add(a.props.currency);
	return set;
}

export async function syncFx(ctx: Ctx): Promise<string> {
	const res = await fetch("https://open.er-api.com/v6/latest/USD", {
		signal: AbortSignal.timeout(30_000),
	});
	if (!res.ok) throw new Error(`exchange rates ${res.status}`);
	const body = Fx.parse(await res.json());
	const day = localDay(new Date(body.time_last_update_unix * 1000), ctx.cfg.owner.timezone);
	ctx.raw.put("finance.fx", "usd", day, body);
	return `${applyFx(ctx, body)}; ${backfillHome(ctx)} transactions converted`;
}

export function applyFx(ctx: Ctx, payload: unknown): string {
	const body = Fx.parse(payload);
	const day = localDay(new Date(body.time_last_update_unix * 1000), ctx.cfg.owner.timezone);
	const at = noonOf(day, ctx.cfg.owner.timezone);
	let n = 0;
	for (const cur of trackedCurrencies(ctx)) {
		const rate = body.rates[cur];
		if (!rate) continue;
		ctx.onto.observe({
			metric: `fx.${cur}`,
			at,
			value: rate,
			unit: `${cur}/USD`,
			source: "finance.fx",
		});
		n++;
	}
	return `${n} rates for ${day}`;
}
