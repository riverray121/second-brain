/**
 * A tiny HTML template: `html\`<p>${value}</p>\`` escapes every interpolated value unless it is
 * already `Safe` (another template, or `raw()`). Arrays are joined; null, undefined and false render
 * nothing.
 */
export class Safe {
	readonly value: string;

	constructor(value: string) {
		this.value = value;
	}
	toString(): string {
		return this.value;
	}
}

export type Html = Safe;
type Part = Safe | string | number | null | undefined | false | Part[];

const ESC: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

export function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => ESC[c] ?? c);
}

function render(p: Part): string {
	if (p === null || p === undefined || p === false) return "";
	if (p instanceof Safe) return p.value;
	if (Array.isArray(p)) return p.map(render).join("");
	return escapeHtml(String(p));
}

export function html(strings: TemplateStringsArray, ...values: Part[]): Safe {
	let out = strings[0] ?? "";
	for (let i = 0; i < values.length; i++) out += render(values[i]) + (strings[i + 1] ?? "");
	return new Safe(out);
}

export function raw(s: string): Safe {
	return new Safe(s);
}

/**
 * Minimal, safe markdown for agent replies and notes: headings, bold, italics, code, links,
 * bullet and numbered lists, tables, paragraphs. Input is escaped first.
 */
export function markdown(src: string): Safe {
	const lines = escapeHtml(src.replace(/\r/g, "")).split("\n");
	const out: string[] = [];
	let list: "ul" | "ol" | null = null;
	let table: string[][] | null = null;
	const inline = (s: string) =>
		s
			.replace(/`([^`]+)`/g, "<code>$1</code>")
			.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
			.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
			.replace(/\[([^\]]+)\]\(((?:https?:\/\/|\/)[^)\s]+)\)/g, '<a href="$2">$1</a>');
	const closeList = () => {
		if (list) out.push(`</${list}>`);
		list = null;
	};
	const closeTable = () => {
		if (!table) return;
		const [head, ...body] = table;
		out.push(
			`<div class="table-wrap"><table><thead><tr>${(head ?? []).map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body
				.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
				.join("")}</tbody></table></div>`,
		);
		table = null;
	};
	for (const line of lines) {
		const t = line.trim();
		if (/^\|.*\|$/.test(t)) {
			closeList();
			if (/^\|[\s:|-]+\|$/.test(t)) continue;
			table ??= [];
			table.push(
				t
					.slice(1, -1)
					.split("|")
					.map((c) => c.trim()),
			);
			continue;
		}
		closeTable();
		const h = /^(#{1,4})\s+(.*)$/.exec(t);
		const ul = /^[-*•]\s+(.*)$/.exec(t);
		const ol = /^\d+[.)]\s+(.*)$/.exec(t);
		if (h) {
			closeList();
			out.push(`<h4>${inline(h[2] ?? "")}</h4>`);
		} else if (ul || ol) {
			const kind = ul ? "ul" : "ol";
			if (list !== kind) {
				closeList();
				out.push(`<${kind}>`);
				list = kind;
			}
			out.push(`<li>${inline((ul ?? ol)?.[1] ?? "")}</li>`);
		} else if (t === "") {
			closeList();
		} else {
			closeList();
			out.push(`<p>${inline(t)}</p>`);
		}
	}
	closeList();
	closeTable();
	return raw(out.join(""));
}
