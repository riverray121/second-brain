import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { addDays } from "../../core/time.ts";
import { CATEGORIES, type Txn, type TxnProps, txnRows } from "./model.ts";

/**
 * Categorization, cheapest first: the owner's merchant rules, then built-in patterns, then one
 * batched model call for merchants nobody has seen. Every model answer becomes a rule, so each
 * merchant is asked about once.
 */

const RULES_KEY = "finance.rules";

export interface Rule {
	category: string;
	source: "owner" | "llm";
}

export function rules(ctx: Ctx): Record<string, Rule> {
	return ctx.kv.get<Record<string, Rule>>(RULES_KEY, {});
}

function saveRule(ctx: Ctx, merchant: string, rule: Rule): void {
	const all = rules(ctx);
	// A model never overrides the owner.
	if (all[merchant]?.source === "owner" && rule.source !== "owner") return;
	all[merchant] = rule;
	ctx.kv.set(RULES_KEY, all);
}

const TRANSFER =
	/payment thank ?you|autopay|auto pay|online transfer|transfer (to|from)|xfer|credit card payment|card payment|epay|applecard gsbank payment|apple card payment|payment - thank|zelle (to|from) (?:me|self)|ach (?:pmt|payment).*(?:card|chase|amex|citi|discover|apple)|robinhood (?:deposit|withdrawal)|wire (?:to|from) self|轉帳|跨行轉/i;

const PATTERNS: [RegExp, string][] = [
	[/uber eats|doordash|grubhub|foodpanda|ubereats|deliveroo/i, "Dining"],
	[/\buber\b|lyft|taxi|grab\b|line taxi|55688/i, "Rides"],
	[/starbucks|coffee|cafe|café|blue bottle|louisa|cama|咖啡/i, "Coffee"],
	[
		/whole foods|trader joe|safeway|costco|carrefour|家樂福|全聯|px ?mart|7-?eleven|family ?mart|全家|grocery|supermarket|wellcome|頂好/i,
		"Groceries",
	],
	[
		/restaurant|pizza|burger|sushi|ramen|kitchen|bistro|grill|mcdonald|kfc|chipotle|麵|餐|飯/i,
		"Dining",
	],
	[
		/netflix|spotify|youtube premium|apple\.com\/bill|icloud|hulu|disney\+|chatgpt|openai|anthropic|claude\.ai|github|notion|dropbox|google one|patreon/i,
		"Subscriptions",
	],
	[
		/chunghwa|中華電信|taiwan mobile|台灣大哥大|far ?eastone|遠傳|verizon|t-mobile|at&t|comcast|xfinity/i,
		"Phone & internet",
	],
	[
		/airbnb|hotel|marriott|hilton|expedia|booking\.com|airline|airlines|eva air|長榮|china airlines|華航|united|delta|jetblue|agoda/i,
		"Travel",
	],
	[
		/mrt|metro|easycard|悠遊卡|thsr|高鐵|台鐵|mta|bart|clipper|parking|shell|chevron|exxon|gas station|中油/i,
		"Transport",
	],
	[/pharmacy|cvs|walgreens|clinic|hospital|dental|醫院|診所|藥局|medical/i, "Health"],
	[/gym|fitness|climbing|equinox|classpass|world gym/i, "Fitness"],
	[
		/amazon|amzn|target|walmart|uniqlo|ikea|muji|shopee|蝦皮|momo|pchome|best buy|apple store/i,
		"Shopping",
	],
	[/steam|playstation|nintendo|cinema|movie|theater|ticketmaster|kkbox/i, "Entertainment"],
	[
		/interest charge|late fee|foreign transaction fee|annual fee|overdraft|service fee|atm fee|手續費/i,
		"Fees & interest",
	],
	[/irs|tax payment|franchise tax|國稅|綜所稅/i, "Taxes"],
	[/payroll|direct dep|salary|薪資|dividend|interest paid|interest payment/i, "Income"],
	[/rent|landlord|房租|property mgmt/i, "Rent & housing"],
	[/electric|water bill|gas bill|台電|自來水|utility/i, "Utilities"],
	[/coursera|udemy|tuition|leetcode|book/i, "Education"],
];

export function isTransfer(description: string): boolean {
	return TRANSFER.test(description);
}

export function categorizeLocal(
	ctx: Ctx,
	merchant: string,
	description: string,
): { category: string | null; source: TxnProps["categorySource"]; transfer: boolean } {
	const rule = rules(ctx)[merchant];
	// The owner's rule outranks every pattern, including the transfer one.
	if (rule?.source === "owner")
		return { category: rule.category, source: "rule", transfer: rule.category === "Transfers" };
	if (isTransfer(description)) return { category: "Transfers", source: "auto", transfer: true };
	if (rule)
		return {
			category: rule.category,
			source: "llm",
			transfer: rule.category === "Transfers",
		};
	for (const [re, cat] of PATTERNS)
		if (re.test(description) || re.test(merchant))
			return { category: cat, source: "auto", transfer: false };
	return { category: null, source: null, transfer: false };
}

/** The owner's correction: a rule for the merchant, applied to every transaction from it. */
export function recategorize(ctx: Ctx, txnId: string, category: string): number {
	if (!(CATEGORIES as readonly string[]).includes(category))
		throw new Error(`unknown category ${category}; use one of ${CATEGORIES.join(", ")}`);
	const t = ctx.onto.get<TxnProps>(txnId);
	if (t?.type !== "txn") throw new Error(`no transaction ${txnId}`);
	saveRule(ctx, t.props.merchant, { category, source: "owner" });
	const same = txnRows(ctx, "json_extract(props, '$.merchant') = ?", t.props.merchant);
	for (const s of same) {
		ctx.onto.upsert<TxnProps>({
			type: "txn",
			key: s.key,
			props: { ...s.props, category, categorySource: "owner", transfer: category === "Transfers" },
			source: s.source,
		});
	}
	return same.length;
}

/**
 * Card payments and moves between the owner's own accounts: an outflow in one account and an
 * equal inflow in another within three days. Both sides are marked as transfers.
 */
export function pairTransfers(ctx: Ctx, since: string): number {
	// Owner-set categories and income are never reinterpreted as transfers.
	const txns = txnRows(
		ctx,
		"json_extract(props, '$.date') >= ? AND json_extract(props, '$.transfer') = 0",
		since,
	).filter((t) => t.props.categorySource !== "owner" && t.props.category !== "Income");
	const typeOf = new Map<string, string>();
	const accountType = (id: string) => {
		if (!typeOf.has(id)) typeOf.set(id, String(ctx.onto.get(id)?.props.type ?? "other"));
		return typeOf.get(id) as string;
	};
	// An equal charge and refund in two accounts is not a transfer unless one side says it is, or
	// the money leaves a bank account and lands on a card (a card payment).
	const plausible = (out: Txn, inn: Txn) => {
		if (isTransfer(out.props.description) || isTransfer(inn.props.description)) return true;
		const from = accountType(out.props.account);
		return (
			(from === "checking" || from === "savings") && accountType(inn.props.account) === "credit"
		);
	};
	let n = 0;
	const used = new Set<string>();
	for (const out of txns) {
		if (out.props.amount >= 0 || used.has(out.id)) continue;
		const match = txns.find(
			(inn) =>
				!used.has(inn.id) &&
				inn.props.account !== out.props.account &&
				inn.props.currency === out.props.currency &&
				Math.abs(inn.props.amount + out.props.amount) < 0.005 &&
				Math.abs(new Date(inn.props.date).getTime() - new Date(out.props.date).getTime()) <=
					3 * 86_400_000 &&
				plausible(out, inn),
		);
		if (!match) continue;
		for (const t of [out, match]) {
			used.add(t.id);
			ctx.onto.upsert<TxnProps>({
				type: "txn",
				key: t.key,
				props: { ...t.props, transfer: true, category: "Transfers", categorySource: "auto" },
				source: t.source,
			});
		}
		n += 2;
	}
	return n;
}

const Answer = z.object({
	merchants: z.array(z.object({ merchant: z.string(), category: z.enum(CATEGORIES) })),
});

/** One model call for up to 80 unknown merchants; answers become rules and apply at once. */
export async function categorizeUnknown(ctx: Ctx): Promise<number> {
	const pending = txnRows(
		ctx,
		"json_extract(props, '$.category') IS NULL AND json_extract(props, '$.date') >= ?",
		addDays(ctx.today(), -400),
	);
	if (pending.length === 0) return 0;
	const byMerchant = new Map<string, { description: string; amount: number; currency: string }>();
	for (const t of pending)
		if (!byMerchant.has(t.props.merchant))
			byMerchant.set(t.props.merchant, {
				description: t.props.description,
				amount: t.props.amount,
				currency: t.props.currency,
			});
	const batch = [...byMerchant.entries()].slice(0, 80);
	const out = await ctx.llm.json({
		name: "categorize-merchants",
		system: `You categorize one person's bank and card transactions by merchant. They live in ${ctx.cfg.owner.timezone.split("/")[1] ?? "their city"} and spend in several currencies. Use exactly one category from the list for each merchant. Negative amounts are money out. Use Other only when nothing fits.`,
		prompt: `Categories: ${CATEGORIES.join(", ")}\n\nMerchants:\n${batch.map(([m, s]) => `- ${m} | raw: ${s.description} | ${s.amount} ${s.currency}`).join("\n")}`,
		schema: Answer,
		effort: "low",
	});
	for (const a of out.merchants) saveRule(ctx, a.merchant, { category: a.category, source: "llm" });
	let n = 0;
	for (const t of pending) {
		const rule = rules(ctx)[t.props.merchant];
		if (!rule) continue;
		ctx.onto.upsert<TxnProps>({
			type: "txn",
			key: t.key,
			props: {
				...t.props,
				category: rule.category,
				categorySource: "llm",
				transfer: rule.category === "Transfers",
			},
			source: t.source,
		});
		n++;
	}
	return n;
}
