import assert from "node:assert/strict";
import { test } from "node:test";
import { noonOf } from "../src/core/ontology.ts";
import {
	detectSubscriptions,
	monthSummary,
	suggestBudgets,
} from "../src/modules/finance/analysis.ts";
import {
	categorizeLocal,
	isTransfer,
	pairTransfers,
	recategorize,
} from "../src/modules/finance/categorize.ts";
import { applyStatement } from "../src/modules/finance/imports.ts";
import { financeModule } from "../src/modules/finance/index.ts";
import {
	addTxn,
	normalizeMerchant,
	type Txn,
	txnRows,
	upsertAccount,
} from "../src/modules/finance/model.ts";
import { CSV_SHAPES, parseCsv, parseMapped, parseOfx } from "../src/modules/finance/parse.ts";
import { testKernel } from "./helpers.ts";

const OFX = `OFXHEADER:100
DATA:OFXSGML
<OFX><SIGNONMSGSRSV1><SONRS><FI><ORG>Wells Fargo<FID>3000</FI></SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>121000248<ACCTID>1234567890<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST><DTSTART>20261101<DTEND>20261130
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103120000.000<TRNAMT>-12.50<FITID>A1<NAME>BLUE BOTTLE COFFEE<MEMO>CARD 1234
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261115<TRNAMT>2500.00<FITID>A2<NAME>ACME PAYROLL
</BANKTRANLIST><LEDGERBAL><BALAMT>3120.44<DTASOF>20261130</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

test("OFX SGML statement parses transactions, account, and balance", () => {
	const st = parseOfx(OFX);
	assert.equal(st.institution, "Wells Fargo");
	assert.equal(st.type, "checking");
	assert.equal(st.mask, "7890");
	assert.deepEqual(
		st.txns.map((t) => [t.date, t.amount, t.externalId]),
		[
			["2026-11-03", -12.5, "A1"],
			["2026-11-15", 2500, "A2"],
		],
	);
	assert.equal(st.txns[0]?.description, "BLUE BOTTLE COFFEE CARD 1234");
	assert.deepEqual(st.balance, { value: 3120.44, day: "2026-11-30" });
});

function shape(csv: string, filename = "export.csv") {
	const rows = parseCsv(csv);
	const s = CSV_SHAPES.find((x) => x.match(rows[0] ?? [], filename));
	assert.ok(s, "no shape matched");
	return { id: s.id, st: s.parse(rows, filename) };
}

test("Apple Card CSV flips purchases to negative and marks payments", () => {
	const { id, st } = shape(
		`Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By
11/02/2026,11/03/2026,"UBER *EATS, SAN FRANCISCO",Uber Eats,Restaurants,Purchase,23.40,Sam
11/20/2026,11/20/2026,ACH DEPOSIT INTERNET TRANSFER,Payment,Payment,Payment,-500.00,Sam`,
	);
	assert.equal(id, "apple-card");
	assert.deepEqual(
		st.txns.map((t) => t.amount),
		[-23.4, 500],
	);
	assert.equal(st.txns[0]?.description, "Uber Eats");
	assert.equal(st.txns[1]?.category, "Transfers");
});

test("Chase card CSV keeps signs and reads the mask from the filename", () => {
	const { id, st } = shape(
		`Transaction Date,Post Date,Description,Category,Type,Amount,Memo
11/05/2026,11/06/2026,NETFLIX.COM,Entertainment,Sale,-15.49,`,
		"Chase4321_Activity20261201.CSV",
	);
	assert.equal(id, "chase-card");
	assert.equal(st.mask, "4321");
	assert.equal(st.txns[0]?.amount, -15.49);
});

test("Wells Fargo headerless CSV and Robinhood activity CSV", () => {
	const wf = shape(
		`"11/04/2026","-42.10","*","","SAFEWAY #123"\n"11/05/2026","1000.00","*","","ONLINE TRANSFER FROM SAV"`,
	);
	assert.equal(wf.id, "wells-fargo");
	assert.deepEqual(
		wf.st.txns.map((t) => t.amount),
		[-42.1, 1000],
	);

	const rh = shape(
		`"Activity Date","Process Date","Settle Date","Instrument","Description","Trans Code","Quantity","Price","Amount"
"11/03/2026","11/03/2026","11/04/2026","VTI","Vanguard Total Stock Market ETF","Buy","2","$280.00","($560.00)"
"11/10/2026","11/10/2026","11/10/2026","VTI","Cash Div","CDIV","","","$3.10"
"","","","","The data provided is for informational purposes only.","","","",""`,
	);
	assert.equal(rh.id, "robinhood");
	assert.deepEqual(
		rh.st.txns.map((t) => [t.amount, t.category]),
		[
			[-560, "Investments"],
			[3.1, "Income"],
		],
	);
});

test("an unknown CSV parses through a column mapping, including ROC dates", () => {
	const rows = parseCsv(
		"交易日,摘要,支出,存入\n115/11/03,全聯福利中心,350,\n115/11/05,薪資,,52000",
	);
	const st = parseMapped(rows, {
		institution: "Harbor Savings Bank",
		accountName: "Savings",
		type: "savings",
		currency: "TWD",
		dateColumn: 0,
		dateOrder: "YMD",
		descriptionColumn: 1,
		amountColumn: null,
		debitColumn: 2,
		creditColumn: 3,
		outflowPositive: false,
		headerRows: 1,
	});
	assert.deepEqual(
		st.txns.map((t) => [t.date, t.amount]),
		[
			["2026-11-03", -350],
			["2026-11-05", 52000],
		],
	);
});

test("merchant names normalize to a stable form", () => {
	assert.equal(normalizeMerchant("SQ *BLUE BOTTLE COFFEE 1234 SAN FRAN"), "Blue Bottle Coffee");
	assert.equal(normalizeMerchant("NETFLIX.COM"), "Netflix.com");
});

test("the same transaction from two sources is stored once", () => {
	const { ctx } = testKernel([financeModule]);
	const st = parseOfx(OFX);
	const a = applyStatement(ctx, st, "finance.file", "D1");
	assert.equal(a.added, 2);
	const again = applyStatement(
		ctx,
		{
			...st,
			txns: st.txns.map((t) => ({
				...t,
				date: t.date === "2026-11-03" ? "2026-11-04" : t.date,
				externalId: `other-${t.externalId}`,
			})),
		},
		"finance.statement",
		"D2",
	);
	assert.equal(again.added, 0);
	assert.equal(txnRows(ctx, "1 = 1").length, 2);
	assert.equal(ctx.onto.latest("balance")?.value, 3120.44);
});

test("transfers are detected by description and by pairing opposite amounts", () => {
	assert.ok(isTransfer("Payment Thank You - Web"));
	assert.ok(isTransfer("ONLINE TRANSFER TO SAV XXXX1234"));
	assert.ok(!isTransfer("Trader Joe's"));
	const { ctx } = testKernel([financeModule]);
	const cat = (m: string, d: string) => categorizeLocal(ctx, m, d);
	const chk = upsertAccount(ctx, {
		institution: "Chase",
		name: "Checking",
		type: "checking",
		currency: "USD",
		mask: "1111",
		source: "t",
	});
	const card = upsertAccount(ctx, {
		institution: "Chase",
		name: "Card",
		type: "credit",
		currency: "USD",
		mask: "2222",
		source: "t",
	});
	addTxn(
		ctx,
		{
			account: chk,
			date: "2026-11-10",
			amount: -700,
			description: "Move money",
			source: "t",
			externalId: "1",
		},
		cat,
	);
	addTxn(
		ctx,
		{
			account: card,
			date: "2026-11-11",
			amount: 700,
			description: "Deposit",
			source: "t",
			externalId: "2",
		},
		cat,
	);
	assert.equal(pairTransfers(ctx, "2026-11-01"), 2);
	assert.ok(
		txnRows(ctx, "1 = 1").every((t) => t.props.transfer && t.props.category === "Transfers"),
	);
	assert.equal(monthSummary(ctx, "2026-11").spent, 0);
});

test("an owner correction becomes a rule for every transaction of that merchant", () => {
	const { ctx } = testKernel([financeModule]);
	const cat = (m: string, d: string) => categorizeLocal(ctx, m, d);
	const acct = upsertAccount(ctx, {
		institution: "Chase",
		name: "Card",
		type: "credit",
		currency: "USD",
		mask: "9",
		source: "t",
	});
	const first = addTxn(
		ctx,
		{
			account: acct,
			date: "2026-11-01",
			amount: -30,
			description: "ZZQ STUDIO",
			source: "t",
			externalId: "1",
		},
		cat,
	);
	addTxn(
		ctx,
		{
			account: acct,
			date: "2026-11-08",
			amount: -30,
			description: "ZZQ STUDIO",
			source: "t",
			externalId: "2",
		},
		cat,
	);
	assert.equal(first.txn.props.category, null);
	assert.equal(recategorize(ctx, first.txn.id, "Fitness"), 2);
	const later = addTxn(
		ctx,
		{
			account: acct,
			date: "2026-11-15",
			amount: -30,
			description: "ZZQ STUDIO",
			source: "t",
			externalId: "3",
		},
		cat,
	);
	assert.equal(later.txn.props.category, "Fitness");
	assert.throws(() => recategorize(ctx, first.txn.id, "Nonsense"));
});

test("monthly charges are detected as subscriptions with price increases", () => {
	const { ctx } = testKernel([financeModule]);
	const cat = (m: string, d: string) => categorizeLocal(ctx, m, d);
	const acct = upsertAccount(ctx, {
		institution: "Chase",
		name: "Card",
		type: "credit",
		currency: "USD",
		mask: "9",
		source: "t",
	});
	const days = ["2026-08-03", "2026-09-03", "2026-10-03", "2026-11-03"];
	for (const [i, d] of days.entries()) {
		addTxn(
			ctx,
			{
				account: acct,
				date: d,
				amount: i === 3 ? -17.99 : -15.49,
				description: "NETFLIX.COM",
				source: "t",
				externalId: d,
			},
			cat,
		);
	}
	addTxn(
		ctx,
		{
			account: acct,
			date: "2026-10-12",
			amount: -60,
			description: "ONE OFF STORE",
			source: "t",
			externalId: "x",
		},
		cat,
	);
	const subs = detectSubscriptions(txnRows(ctx, "1 = 1") as Txn[], "2026-11-20");
	assert.equal(subs.length, 1);
	assert.equal(subs[0]?.cadence, "monthly");
	assert.equal(subs[0]?.amount, 17.99);
	assert.equal(subs[0]?.previousAmount, 15.49);
	assert.equal(subs[0]?.nextDate, "2026-12-03");
});

test("budgets are suggested from the median of the three prior months", () => {
	const { ctx } = testKernel([financeModule]);
	const cat = (m: string, d: string) => categorizeLocal(ctx, m, d);
	const acct = upsertAccount(ctx, {
		institution: "Chase",
		name: "Card",
		type: "credit",
		currency: "USD",
		mask: "9",
		source: "t",
	});
	const spend: [string, number][] = [
		["2026-08-05", -300],
		["2026-09-05", -420],
		["2026-10-05", -351],
	];
	for (const [d, a] of spend) {
		addTxn(
			ctx,
			{ account: acct, date: d, amount: a, description: "WHOLE FOODS", source: "t", externalId: d },
			cat,
		);
	}
	assert.deepEqual(suggestBudgets(ctx, "2026-11"), { Groceries: 360 });
});

test("foreign amounts convert to the home currency through recorded rates", () => {
	const { ctx } = testKernel([financeModule]);
	ctx.onto.observe({
		metric: "fx.TWD",
		at: noonOf("2026-11-01", "Asia/Singapore"),
		value: 32,
		source: "finance.fx",
	});
	const acct = upsertAccount(ctx, {
		institution: "Harbor Savings Bank",
		name: "Savings",
		type: "savings",
		currency: "TWD",
		mask: "5555",
		source: "t",
	});
	assert.equal(acct.props.country, "TW");
	const r = addTxn(
		ctx,
		{
			account: acct,
			date: "2026-11-03",
			amount: -640,
			description: "全聯",
			source: "t",
			externalId: "1",
		},
		(m, d) => categorizeLocal(ctx, m, d),
	);
	assert.equal(r.txn.props.amountHome, -20);
	assert.equal(monthSummary(ctx, "2026-11").byCategory.Groceries, 20);
});

test("every money page renders with data", async () => {
	const { Hono } = await import("hono");
	const { ctx } = testKernel([financeModule]);
	const st = parseOfx(OFX);
	applyStatement(ctx, st, "finance.file", "D1");
	ctx.onto.upsert({
		type: "report",
		key: "2026-11",
		props: {
			month: "2026-11",
			currency: "USD",
			spent: 12.5,
			income: 2500,
			net: 2487.5,
			savingsRate: 0.99,
			categories: [{ category: "Coffee", spent: 12.5, budget: null, average: 0 }],
			topMerchants: [{ merchant: "Blue Bottle Coffee", total: 12.5, count: 1 }],
			changes: [],
			subscriptionsMonthly: 0,
			subscriptions: [],
			netWorthStart: null,
			netWorthEnd: null,
			headline: "Quiet month.",
			recommendations: [{ action: "Keep it up", why: "Low spend", monthlyEffect: 0 }],
			generatedAt: "2026-12-01T01:00:00Z",
		},
		source: "finance",
	});
	const app = new Hono();
	financeModule.routes?.(app, ctx);
	const txn = txnRows(ctx, "1 = 1")[0] as Txn;
	for (const path of [
		"/",
		"/?month=2026-11",
		"/transactions?month=2026-11",
		"/transactions?category=none",
		"/transactions?q=blue",
		`/txn/${txn.key}`,
		"/accounts",
		"/budgets",
		"/reports",
		"/reports/2026-11",
	]) {
		const res = await app.request(path);
		assert.equal(res.status, 200, path);
		assert.match(await res.text(), /<!doctype html>/, path);
	}
	const res = await app.request("/api/recategorize", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: txn.id, category: "Coffee" }),
	});
	assert.equal(res.status, 200);
	assert.ok(await financeModule.brief?.(ctx));
});

test("an owner correction survives re-import and outranks the transfer pattern", () => {
	const { ctx } = testKernel([financeModule]);
	const cat = (m: string, d: string) => categorizeLocal(ctx, m, d);
	const acct = upsertAccount(ctx, {
		institution: "Chase",
		name: "Checking",
		type: "checking",
		currency: "USD",
		mask: "1",
		source: "t",
	});
	const input = {
		account: acct,
		date: "2026-11-01",
		amount: -1800,
		description: "ONLINE TRANSFER TO ACME RENT LLC",
		merchant: "Acme Rent",
		source: "t",
		externalId: "rent-1",
	};
	const first = addTxn(ctx, input, cat);
	assert.equal(first.txn.props.transfer, true);
	recategorize(ctx, first.txn.id, "Rent & housing");
	const again = addTxn(ctx, input, cat);
	assert.equal(again.txn.props.category, "Rent & housing");
	assert.equal(again.txn.props.transfer, false);
	const next = addTxn(ctx, { ...input, date: "2026-12-01", externalId: "rent-2" }, cat);
	assert.equal(next.txn.props.category, "Rent & housing");
	assert.equal(next.txn.props.transfer, false);
	assert.equal(monthSummary(ctx, "2026-11").byCategory["Rent & housing"], 1800);
});

test("refunds, owner categories, and income are not paired as transfers", () => {
	const { ctx } = testKernel([financeModule]);
	const cat = (m: string, d: string) => categorizeLocal(ctx, m, d);
	const card = upsertAccount(ctx, {
		institution: "Chase",
		name: "Card",
		type: "credit",
		currency: "USD",
		mask: "1",
		source: "t",
	});
	const chk = upsertAccount(ctx, {
		institution: "Wells Fargo",
		name: "Checking",
		type: "checking",
		currency: "USD",
		mask: "2",
		source: "t",
	});
	const chk2 = upsertAccount(ctx, {
		institution: "Chase",
		name: "Checking",
		type: "checking",
		currency: "USD",
		mask: "3",
		source: "t",
	});
	const add = (
		account: typeof card,
		date: string,
		amount: number,
		description: string,
		id: string,
	) => addTxn(ctx, { account, date, amount, description, source: "t", externalId: id }, cat);
	add(card, "2026-11-02", -42, "RAMEN BAR", "a");
	add(chk, "2026-11-03", 42, "RAMEN BAR REFUND", "b");
	add(chk, "2026-11-01", 2000, "ACME PAYROLL", "c");
	add(chk2, "2026-11-02", -2000, "LANDLORD JOE", "d");
	const owner = add(card, "2026-11-05", -75, "MYSTERY SHOP", "e");
	recategorize(ctx, owner.txn.id, "Gifts & donations");
	add(chk2, "2026-11-06", 75, "MYSTERY SHOP", "f");
	assert.equal(pairTransfers(ctx, "2026-11-01"), 0);
	assert.ok(txnRows(ctx, "1 = 1").every((t) => !t.props.transfer));
});

test("a posted charge replaces its pending copy", () => {
	const { ctx } = testKernel([financeModule]);
	const cat = (m: string, d: string) => categorizeLocal(ctx, m, d);
	const acct = upsertAccount(ctx, {
		institution: "Chase",
		name: "Card",
		type: "credit",
		currency: "USD",
		mask: "1",
		source: "finance.simplefin",
	});
	const base = {
		account: acct,
		amount: -6.5,
		description: "STARBUCKS",
		source: "finance.simplefin",
	};
	addTxn(ctx, { ...base, date: "2026-11-02", externalId: "pending-1", pending: true }, cat);
	addTxn(ctx, { ...base, date: "2026-11-04", externalId: "posted-1" }, cat);
	const all = txnRows(ctx, "1 = 1");
	assert.equal(all.length, 1);
	assert.equal(all[0]?.props.pending, false);
	assert.equal(monthSummary(ctx, "2026-11").spent, 6.5);
});

test("a card receipt waits for its transaction instead of becoming a cash purchase", async () => {
	const { extractors: makeExtractors, matchReceipts } = await import(
		"../src/modules/finance/imports.ts"
	);
	const { addTxn, upsertAccount, txnRows } = await import("../src/modules/finance/model.ts");
	const k = testKernel([financeModule]);
	const receipt = makeExtractors(k.ctx).find((e) => e.kind === "receipt");
	assert.ok(receipt);
	const doc = { id: "Dr1", sha256: "a".repeat(64), createdAt: "2026-11-22T00:00:00Z" } as never;
	await receipt.apply(doc, {
		merchant: "Anthropic",
		date: "2026-11-22",
		total: 200,
		currency: "USD",
		items: [],
		paymentMethod: "Visa 1234",
		paidInCash: false,
	});
	assert.equal(txnRows(k.ctx, "1 = 1").length, 0, "no cash transaction");
	const account = upsertAccount(k.ctx, {
		key: "chase-card",
		institution: "Chase",
		name: "Rewards Card",
		type: "credit",
		currency: "USD",
		mask: "1234",
		source: "test",
	});
	addTxn(
		k.ctx,
		{
			account,
			date: "2026-11-23",
			amount: -200,
			description: "ANTHROPIC",
			source: "test",
			externalId: "1",
		},
		() => ({ category: "Subscriptions", source: "rule", transfer: false }),
	);
	assert.equal(matchReceipts(k.ctx), 1);
	const [t] = txnRows(k.ctx, "1 = 1");
	assert.equal(t?.props.receiptDoc, "Dr1");
});
