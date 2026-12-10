import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type { Ctx } from "../../core/context.ts";
import { computeYear, slug, taxDocs } from "./rules.ts";

const exec = promisify(execFile);

/** Zips every tax document of a year with a summary, for TurboTax import by hand or an accountant. */
export async function buildPacket(ctx: Ctx, year: number): Promise<string> {
	const docs = taxDocs(ctx, year);
	if (docs.length === 0) throw new Error(`no tax documents for ${year} yet`);
	const dir = join(ctx.cfg.paths.data, "cache", `tax-packet-${year}`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const files: string[] = [];
	for (const d of docs) {
		const v = ctx.vault.get(d.props.doc);
		if (!v) throw new Error(`document ${d.props.doc} for ${d.title} is missing from the vault`);
		const name = `${slug(d.props.form)}-${slug(d.props.payer)}${extname(v.filename).toLowerCase()}`;
		copyFileSync(v.path, join(dir, name));
		files.push(name);
	}
	const y = computeYear(ctx, year);
	const sum = (
		k:
			| "wages"
			| "interest"
			| "ordinaryDividends"
			| "proceeds"
			| "costBasis"
			| "otherIncome"
			| "federalWithheld"
			| "stateWithheld"
			| "foreignTaxPaid",
	) => docs.reduce((s, d) => s + (d.props.currency === "USD" ? (d.props[k] ?? 0) : 0), 0);
	const md = [
		`# Tax year ${year}`,
		"",
		"## Documents",
		...docs.map(
			(d) => `- ${d.props.form}, ${d.props.payer} (${d.props.country}, ${d.props.currency})`,
		),
		"",
		"## US totals from forms (USD)",
		`- Wages: ${sum("wages")}`,
		`- Interest: ${sum("interest")}`,
		`- Ordinary dividends: ${sum("ordinaryDividends")}`,
		`- Brokerage proceeds: ${sum("proceeds")}, cost basis: ${sum("costBasis")}`,
		`- Other income: ${sum("otherIncome")}`,
		`- Federal withheld: ${sum("federalWithheld")}, state withheld: ${sum("stateWithheld")}, foreign tax paid: ${sum("foreignTaxPaid")}`,
		"",
		"## Non-USD forms",
		...docs
			.filter((d) => d.props.currency !== "USD")
			.map(
				(d) =>
					`- ${d.props.form}, ${d.props.payer}: wages ${d.props.wages ?? 0}, withheld ${d.props.federalWithheld ?? 0} ${d.props.currency}`,
			),
		"",
		"## Checklist",
		...y.expected.map((e) => `- [${e.received ? "x" : " "}] ${e.form}, ${e.payer}`),
		"",
		"## Deadlines",
		...y.deadlines.map((d) => `- ${d.label}: ${d.due}${d.done ? " (done)" : ""}. ${d.note}`),
		...(y.fbar
			? [
					"",
					`## FBAR test`,
					`Aggregate of each foreign account's highest balance: USD ${y.fbar.aggregateMaxUsd} (${y.fbar.required ? "over" : "under"} the USD 10,000 threshold).`,
					...y.fbar.accounts.map((a) => `- ${a.name}: max USD ${a.maxUsd}`),
				]
			: []),
	].join("\n");
	writeFileSync(join(dir, "summary.md"), md);
	files.push("summary.md");
	const zip = join(ctx.cfg.paths.data, "cache", `tax-packet-${year}.zip`);
	rmSync(zip, { force: true });
	await exec("zip", ["-j", "-q", zip, ...files.map((f) => join(dir, f))]);
	return zip;
}
