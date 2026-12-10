import type { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import {
	ago,
	bars,
	chips,
	empty,
	type Html,
	hero,
	html,
	lineChart,
	money,
	page,
	pill,
	rows,
	section,
	shortDate,
	spark,
	stat,
	stats,
} from "../../ui/kit.ts";
import {
	budgets,
	homeValue,
	latestBalances,
	monthlyCost,
	monthSummary,
	setBudget,
	spendTrend,
	subscriptions,
	suggestBudgets,
} from "./analysis.ts";
import { recategorize } from "./categorize.ts";
import {
	CATEGORIES,
	daysInMonth,
	monthOf,
	monthRange,
	NOT_SPENDING,
	prevMonth,
	type Txn,
	txnRows,
} from "./model.ts";
import { monthName, type ReportProps } from "./report.ts";

/** Money pages: this month, transactions, accounts, budgets, reports. */

const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);

function txnRow(ctx: Ctx, t: Txn) {
	const home = ctx.cfg.owner.homeCurrency;
	const v = homeValue(ctx, t);
	const foreign =
		t.props.currency !== home
			? `${t.props.amount.toLocaleString("en-US")} ${t.props.currency}`
			: null;
	return {
		title: t.props.merchant,
		sub: html`${t.props.category ?? "Uncategorized"}${t.props.pending ? " · pending" : ""}${foreign ? ` · ${foreign}` : ""}`,
		right:
			v === null
				? `${t.props.amount} ${t.props.currency}`
				: money(v, home, { cents: true, sign: true }),
		rightSub: shortDate(t.props.date, ctx.today()),
		href: `/finance/txn/${t.key}`,
	};
}

function monthPage(ctx: Ctx, month: string): string {
	const home = ctx.cfg.owner.homeCurrency;
	const today = ctx.today();
	const sum = monthSummary(ctx, month);
	const lines = budgets(ctx, month);
	const totalBudget = lines.reduce((s, b) => s + b.monthly, 0);
	const isCurrent = month === monthOf(today);
	const elapsed = isCurrent ? Number(today.slice(8, 10)) / daysInMonth(month) : 1;
	const trend = spendTrend(ctx, month, 6);
	const budgetMap = new Map(lines.map((b) => [b.category, b.monthly]));
	const cats = Object.entries(sum.byCategory)
		.filter(([, v]) => v > 0)
		.sort((a, b) => b[1] - a[1]);
	const subs = subscriptions(ctx);
	const bals = latestBalances(ctx);
	const nw = ctx.onto.series("networth", { from: `${prevMonth(month, 12)}-01` });
	const remaining = totalBudget - sum.spent;
	const lede =
		sum.count === 0
			? "No transactions for this month yet."
			: totalBudget > 0
				? `${money(sum.spent, home)} of ${money(totalBudget, home)}${isCurrent ? `, ${Math.round(elapsed * 100)}% through the month` : ""}. ${remaining >= 0 ? `${money(remaining, home)} left.` : `${money(-remaining, home)} over.`}`
				: `${money(sum.spent, home)} spent.`;
	const months = Array.from({ length: 6 }, (_, i) => prevMonth(monthOf(today), i));
	const body = html`
		${hero(isCurrent ? "This month" : monthName(month), { eyebrow: "Money", lede })}
		${chips(months.map((m) => ({ label: m === monthOf(today) ? "This month" : (monthName(m).split(" ")[0] ?? m), href: m === monthOf(today) ? "/finance" : `/finance?month=${m}`, active: m === month })))}
		${stats([
			stat("Spent", money(sum.spent, home), { spark: trend.map((t) => t.spent), tone: "accent" }),
			stat("Income", money(sum.income, home)),
			stat("Net", money(sum.net, home, { sign: true }), { tone: sum.net >= 0 ? "good" : "alert" }),
			stat("Savings rate", pct(sum.savingsRate)),
		])}
		${
			cats.length
				? section(
						"Where it went",
						html`<div class="panel">${bars(
							cats.map(([c, v]) => {
								const b = budgetMap.get(c);
								const tone =
									b === undefined
										? "accent"
										: v > b
											? "alert"
											: v > b * elapsed * 1.1
												? "watch"
												: "good";
								return {
									label: c,
									value: v,
									display: money(v, home),
									...(b !== undefined ? { ref: b, sub: `of ${money(b, home)}` } : {}),
									tone,
									href: `/finance/transactions?month=${month}&category=${encodeURIComponent(c)}`,
								};
							}),
						)}</div>`,
						{ href: "/finance/budgets", link: "Budgets" },
					)
				: empty(
						"Nothing spent yet",
						"Connect a bank on the Connections page or drop a statement into the Inbox.",
						{ label: "Connections", href: "/connections" },
					)
		}
		${sum.uncategorized ? html`<p class="muted small">${String(sum.uncategorized)} transactions still need a category. <a href="/finance/transactions?category=none">Review</a></p>` : ""}
		${
			subs.length
				? section(
						"Subscriptions",
						rows(
							subs.slice(0, 8).map((s) => ({
								title: s.props.merchant,
								sub: `${s.props.cadence} · ${s.props.nextDate < today ? "expected" : "next"} ${ago(s.props.nextDate, today)}`,
								right: money(monthlyCost(s.props), home, { cents: true }),
								rightSub: "a month",
							})),
						),
						{
							href: "/finance/accounts#subscriptions",
							link: `${money(
								subs.reduce((t, s) => t + monthlyCost(s.props), 0),
								home,
							)} a month`,
						},
					)
				: ""
		}
		${
			bals.length
				? section(
						"Accounts",
						html`${
							nw.length > 1
								? html`<div class="panel" style="margin-bottom:12px"><div class="stat-label">Net worth</div><div class="stat-value num">${money(nw.at(-1)?.value ?? 0, home)}</div>${spark(
										nw.map((o) => o.value ?? 0),
										{ w: 600, h: 40, tone: "accent" },
									)}</div>`
								: ""
						}${rows(
							bals.map((b) => ({
								title: b.account.title ?? b.account.id,
								sub: `${b.account.props.type} · ${ago(b.day, today)}`,
								right:
									b.home === null ? `${b.value} ${b.account.props.currency}` : money(b.home, home),
								...(b.account.props.currency !== home
									? { rightSub: `${b.value.toLocaleString("en-US")} ${b.account.props.currency}` }
									: {}),
							})),
						)}`,
						{ href: "/finance/accounts", link: "Accounts" },
					)
				: ""
		}
		${section(
			"More",
			rows([
				{ title: "All transactions", href: "/finance/transactions" },
				{ title: "Monthly reports", href: "/finance/reports" },
				{ title: "Budgets", href: "/finance/budgets" },
			]),
		)}`;
	return page(ctx, { title: "Money", active: "/finance", body });
}

function transactionsPage(ctx: Ctx, q: { month?: string; category?: string; q?: string }): string {
	const today = ctx.today();
	const month = q.month ?? monthOf(today);
	const { from, to } = monthRange(month);
	let list: Txn[];
	if (q.q) {
		const like = `%${q.q}%`;
		list = txnRows(
			ctx,
			"(json_extract(props, '$.merchant') LIKE ? OR json_extract(props, '$.description') LIKE ?)",
			like,
			like,
		).slice(0, 300);
	} else if (q.category === "none") {
		list = txnRows(ctx, "json_extract(props, '$.category') IS NULL").slice(0, 300);
	} else {
		list = txnRows(ctx, "json_extract(props, '$.date') BETWEEN ? AND ?", from, to).filter(
			(t) => !q.category || t.props.category === q.category,
		);
	}
	const sum = monthSummary(ctx, month);
	const catChips = Object.entries(sum.byCategory)
		.sort((a, b) => b[1] - a[1])
		.map(([c]) => ({
			label: c,
			href: `/finance/transactions?month=${month}&category=${encodeURIComponent(c)}`,
			active: q.category === c,
		}));
	const months = Array.from({ length: 12 }, (_, i) => prevMonth(monthOf(today), i));
	const body = html`
		${hero("Transactions", { eyebrow: "Money", lede: q.category === "none" ? "Waiting for a category. Tap one to set it; every transaction from that merchant follows." : `${monthName(month)}${q.category ? `, ${q.category}` : ""}` })}
		<form method="get"><input class="search" type="search" name="q" value="${q.q ?? ""}" placeholder="Search merchants"></form>
		${q.q ? "" : chips(months.map((m) => ({ label: monthName(m).replace(/ \d+$/, m.slice(0, 4) === today.slice(0, 4) ? "" : ` ${m.slice(2, 4)}`), href: `/finance/transactions?month=${m}${q.category ? `&category=${encodeURIComponent(q.category)}` : ""}`, active: m === month && !q.q })))}
		${q.q ? "" : chips([{ label: "All", href: `/finance/transactions?month=${month}`, active: !q.category }, ...catChips, { label: "Uncategorized", href: "/finance/transactions?category=none", active: q.category === "none" }])}
		${list.length ? rows(list.map((t) => txnRow(ctx, t))) : empty("No transactions here")}`;
	return page(ctx, { title: "Transactions", active: "/finance", back: "/finance", body });
}

function txnPage(ctx: Ctx, key: string): string | null {
	const t = ctx.onto.get<Txn["props"]>(`txn:${key}`);
	if (!t) return null;
	const acct = ctx.onto.get(t.props.account);
	const home = ctx.cfg.owner.homeCurrency;
	const v = t.props.amountHome;
	const body = html`
		${hero(t.props.merchant, { eyebrow: shortDate(t.props.date), lede: `${t.props.amount.toLocaleString("en-US")} ${t.props.currency}${v !== null && t.props.currency !== home ? ` (${money(v, home, { cents: true })})` : ""}` })}
		<form class="panel stack" data-json="/finance/api/recategorize" data-done="Saved for every ${t.props.merchant} transaction" data-reload>
			<input type="hidden" name="id" value="${t.id}">
			<label class="field">Category<select name="category">${CATEGORIES.map((c) => html`<option ${c === t.props.category ? "selected" : ""}>${c}</option>`)}</select></label>
			<div><button class="button primary" type="submit">Save</button></div>
		</form>
		${section(
			"Details",
			html`<div class="panel"><dl class="kv">
			<dt>Description</dt><dd>${t.props.description}</dd>
			<dt>Account</dt><dd>${acct?.title ?? t.props.account}</dd>
			<dt>Status</dt><dd>${t.props.pending ? "pending" : "posted"}${t.props.transfer ? ", transfer between your accounts" : ""}</dd>
			<dt>Source</dt><dd>${t.props.source}</dd>
			<dt>Category set by</dt><dd>${t.props.categorySource ?? "nobody yet"}</dd>
			${t.props.receiptDoc ? html`<dt>Receipt</dt><dd><a href="/vault/${t.props.receiptDoc}">Open</a></dd>` : ""}
			${t.props.docId ? html`<dt>From</dt><dd><a href="/vault/${t.props.docId}">Statement</a></dd>` : ""}
			</dl></div>`,
		)}`;
	return page(ctx, {
		title: t.props.merchant,
		active: "/finance",
		back: "/finance/transactions",
		body,
	});
}

function accountsPage(ctx: Ctx): string {
	const home = ctx.cfg.owner.homeCurrency;
	const today = ctx.today();
	const bals = latestBalances(ctx);
	const nw = ctx.onto.series("networth", {});
	const subs = subscriptions(ctx);
	const body = html`
		${hero("Accounts", {
			eyebrow: "Money",
			lede: bals.length
				? `Net worth ${money(
						bals.reduce((s, b) => s + (b.home ?? 0), 0),
						home,
					)} across ${bals.length} accounts.`
				: "No balances yet.",
		})}
		${
			nw.length > 1
				? html`<div class="panel">${lineChart(
						nw.map((o) => ({ day: o.day, value: o.value ?? 0 })),
						{ format: (n) => money(n, home) },
					)}</div>`
				: ""
		}
		${section(
			"Balances",
			bals.length
				? rows(
						bals.map((b) => ({
							title: b.account.title ?? b.account.id,
							sub: `${b.account.props.type} · ${b.account.props.country} · as of ${shortDate(b.day, today)}`,
							right:
								b.home === null ? `${b.value} ${b.account.props.currency}` : money(b.home, home),
							...(b.account.props.currency !== home
								? { rightSub: `${b.value.toLocaleString("en-US")} ${b.account.props.currency}` }
								: {}),
						})),
					)
				: empty("No balances", "They arrive with the bank feed and with statements."),
		)}
		${section(
			"Subscriptions",
			subs.length
				? rows(
						subs.map((s) => ({
							title: s.props.merchant,
							sub: `${s.props.cadence} since ${shortDate(s.props.firstSeen, today)} · ${s.props.charges} charges · ${s.props.nextDate < today ? "expected" : "next"} ${shortDate(s.props.nextDate, today)}`,
							right: `${s.props.amount} ${s.props.currency}`,
							rightSub: `${money(monthlyCost(s.props), home, { cents: true })}/mo`,
						})),
					)
				: empty(
						"None detected",
						"Recurring charges show up here after two or three months of data.",
					),
			{ id: "subscriptions" },
		)}`;
	return page(ctx, { title: "Accounts", active: "/finance", back: "/finance", body });
}

function budgetsPage(ctx: Ctx): string {
	const home = ctx.cfg.owner.homeCurrency;
	const month = monthOf(ctx.today());
	const lines = new Map(budgets(ctx, month).map((b) => [b.category, b]));
	const suggested = suggestBudgets(ctx, month);
	const sum = monthSummary(ctx, month);
	const cats = CATEGORIES.filter((c) => !NOT_SPENDING.has(c));
	const body = html`
		${hero("Budgets", { eyebrow: "Money", lede: "Monthly limits per category. Where you set none, I use your typical month (the median of the last three)." })}
		<div class="rows">${cats.map((c) => {
			const b = lines.get(c);
			return html`<form class="row" data-json="/finance/api/budget" data-done="Saved">
				<input type="hidden" name="category" value="${c}">
				<div class="row-main"><div class="row-title">${c}</div><div class="row-sub">${money(sum.byCategory[c] ?? 0, home)} this month${suggested[c] ? ` · typical ${money(suggested[c] ?? 0, home)}` : ""}${b?.source === "owner" ? " · yours" : ""}</div></div>
				<input name="monthly" inputmode="decimal" style="width:96px;text-align:right" class="search" value="${b?.source === "owner" ? String(b.monthly) : ""}" placeholder="${suggested[c] ? String(suggested[c]) : "none"}">
				<button class="button" type="submit">Set</button>
			</form>`;
		})}</div>`;
	return page(ctx, { title: "Budgets", active: "/finance", back: "/finance", body });
}

function reportsPage(ctx: Ctx): string {
	const home = ctx.cfg.owner.homeCurrency;
	const list = ctx.onto.list<ReportProps>("report", { orderBy: "key" });
	const body = html`
		${hero("Monthly reports", { eyebrow: "Money", lede: "Written on the first of each month for the month before." })}
		${list.length ? rows(list.map((r) => ({ title: monthName(r.props.month), sub: r.props.headline, right: money(r.props.spent, home), rightSub: `saved ${pct(r.props.savingsRate)}`, href: `/finance/reports/${r.props.month}` }))) : empty("No reports yet", "The first one arrives on the 1st, once a month of transactions exists.")}`;
	return page(ctx, { title: "Reports", active: "/finance", back: "/finance", body });
}

function reportPage(ctx: Ctx, month: string): string | null {
	const r = ctx.onto.get<ReportProps>(`report:${month}`)?.props;
	if (!r) return null;
	const c = r.currency;
	const recs: Html[] = r.recommendations.map(
		(x) =>
			html`<article class="finding"><div class="finding-head"><span class="dot tone-good"></span><h3>${x.action}</h3>${pill(`${money(x.monthlyEffect, c)}/mo`, "good")}</div><p>${x.why}</p></article>`,
	);
	const body = html`
		${hero(monthName(month), { eyebrow: "Monthly report", lede: r.headline })}
		${stats([
			stat("Spent", money(r.spent, c)),
			stat("Income", money(r.income, c)),
			stat("Net", money(r.net, c, { sign: true }), { tone: r.net >= 0 ? "good" : "alert" }),
			stat("Savings rate", pct(r.savingsRate)),
		])}
		${recs.length ? section("What to change", recs) : ""}
		${section(
			"By category",
			html`<div class="panel">${bars(
				r.categories
					.filter((x) => x.spent > 0)
					.map((x) => ({
						label: x.category,
						value: x.spent,
						display: money(x.spent, c),
						ref: x.budget ?? x.average,
						sub: `${x.budget !== null ? `budget ${money(x.budget, c)} · ` : ""}3-month average ${money(x.average, c)}`,
						tone: x.budget !== null && x.spent > x.budget ? "alert" : "accent",
					})),
			)}</div>`,
		)}
		${r.changes.length ? section("Biggest changes", rows(r.changes.map((x) => ({ title: x.category, right: money(x.delta, c, { sign: true }), rightSub: "vs. average" })))) : ""}
		${section("Top merchants", rows(r.topMerchants.map((m) => ({ title: m.merchant, sub: m.count === 1 ? "once" : `${m.count} times`, right: money(m.total, c) }))))}
		${r.subscriptions.length ? section(`Subscriptions, ${money(r.subscriptionsMonthly, c)} a month`, rows(r.subscriptions.map((s) => ({ title: s.merchant, sub: s.cadence, right: money(s.monthly, c, { cents: true }) })))) : ""}
		${r.netWorthStart !== null && r.netWorthEnd !== null ? html`<p class="muted small">Net worth ${money(r.netWorthStart, c)} to ${money(r.netWorthEnd, c)}.</p>` : ""}`;
	return page(ctx, {
		title: `Money in ${monthName(month)}`,
		active: "/finance",
		back: "/finance/reports",
		body,
	});
}

export function routes(app: Hono, ctx: Ctx): void {
	app.get("/", (c) => {
		const m = c.req.query("month");
		return c.html(monthPage(ctx, m && /^\d{4}-\d{2}$/.test(m) ? m : monthOf(ctx.today())));
	});
	app.get("/transactions", (c) =>
		c.html(
			transactionsPage(ctx, {
				month: c.req.query("month"),
				category: c.req.query("category"),
				q: c.req.query("q"),
			}),
		),
	);
	app.get("/txn/:key", (c) => {
		const p = txnPage(ctx, c.req.param("key"));
		return p ? c.html(p) : c.notFound();
	});
	app.get("/accounts", (c) => c.html(accountsPage(ctx)));
	app.get("/budgets", (c) => c.html(budgetsPage(ctx)));
	app.get("/reports", (c) => c.html(reportsPage(ctx)));
	app.get("/reports/:month", (c) => {
		const p = reportPage(ctx, c.req.param("month"));
		return p ? c.html(p) : c.notFound();
	});
	app.post("/api/recategorize", async (c) => {
		const b = z.object({ id: z.string(), category: z.string() }).parse(await c.req.json());
		return c.json({ updated: recategorize(ctx, b.id, b.category) });
	});
	app.post("/api/budget", async (c) => {
		const b = z.object({ category: z.string(), monthly: z.string() }).parse(await c.req.json());
		const v = b.monthly.trim() === "" ? null : Number(b.monthly.replace(/[^\d.]/g, ""));
		if (v !== null && !Number.isFinite(v)) return c.text("not a number", 400);
		setBudget(ctx, b.category, v);
		return c.json({ ok: true });
	});
}

export function spendingTone(
	ctx: Ctx,
	month: string,
): { spent: number; budget: number; elapsed: number } {
	const sum = monthSummary(ctx, month);
	const total = budgets(ctx, month).reduce((s, b) => s + b.monthly, 0);
	const today = ctx.today();
	const elapsed = month === monthOf(today) ? Number(today.slice(8, 10)) / daysInMonth(month) : 1;
	return { spent: sum.spent, budget: total, elapsed };
}
