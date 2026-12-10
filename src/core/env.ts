import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Secrets live in `.env` at the repo root, one KEY=value per line. Connectors read them through
 * `secret()` so a key set at runtime (for example by a connect tool) takes effect without a restart.
 */
let file = "";
const values = new Map<string, string>();

export function loadEnv(root: string): void {
	file = resolve(root, ".env");
	values.clear();
	if (!existsSync(file)) return;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
		if (m?.[1]) values.set(m[1], m[2]?.replace(/^"(.*)"$/, "$1") ?? "");
	}
}

export function secret(key: string): string | undefined {
	const v = values.get(key) ?? process.env[key];
	return v ? v : undefined;
}

export function requireSecret(key: string): string {
	const v = secret(key);
	if (!v) throw new Error(`${key} is not set in .env`);
	return v;
}

/** Writes or replaces one key in `.env`. */
export function setSecret(key: string, value: string): void {
	if (!file) throw new Error("env not loaded");
	if (/[\n\r]/.test(value)) throw new Error(`${key}: value contains a newline`);
	const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
	const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
	if (idx >= 0) lines[idx] = `${key}=${value}`;
	else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${key}=${value}`);
	writeFileSync(file, `${lines.join("\n").replace(/\n*$/, "")}\n`, { mode: 0o600 });
	values.set(key, value);
}
