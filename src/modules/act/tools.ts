import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorMessage } from "../../core/log.ts";
import { tool } from "../../core/tool.ts";
import { KEYS, type Key, type Phone } from "./adb.ts";
import type { Exec } from "./exec.ts";

const MAX_HEIGHT = 1080;

/** A screenshot no taller than 1080 px, with the scale back to real screen pixels. */
export async function screenshot(
	phone: Phone,
	exec: Exec,
): Promise<{ png: Buffer; width: number; height: number; scale: number }> {
	const [png, size] = await Promise.all([phone.screencap(), phone.size()]);
	const shotHeight = png.readUInt32BE(20);
	if (shotHeight <= MAX_HEIGHT) return { png, ...size, scale: size.height / shotHeight };
	const dir = mkdtempSync(join(tmpdir(), "brain-phone-"));
	try {
		const src = join(dir, "screen.png");
		const out = join(dir, "small.png");
		writeFileSync(src, png);
		await exec("/usr/bin/sips", ["-Z", String(MAX_HEIGHT), src, "--out", out], {
			timeoutMs: 30_000,
		});
		const small = readFileSync(out);
		return { png: small, ...size, scale: size.height / small.readUInt32BE(20) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** MCP tools to drive the Android phone directly: look, tap, type, open apps. */
/**
 * `gate` throws unless the owner has allowed control; every tool that changes what is on the phone
 * calls it first. Status, screenshots, and the app list only read.
 */
export function phoneTools(server: McpServer, phone: Phone, exec: Exec, gate: () => void): void {
	tool(
		server,
		"phone_status",
		"The Android phone: serial, model, battery, whether the screen is on, the app in front, and screen size in pixels.",
		{},
		() => phone.status(),
	);

	server.registerTool(
		"phone_screen",
		{
			description:
				"A screenshot of the Android phone. Tap coordinates are in real screen pixels: multiply image pixels by the returned `scale`. Wake the screen first with phone_key wake if it is off.",
			inputSchema: {},
		},
		async () => {
			try {
				const s = await screenshot(phone, exec);
				return {
					content: [
						{ type: "image" as const, data: s.png.toString("base64"), mimeType: "image/png" },
						{
							type: "text" as const,
							text: JSON.stringify({
								screenWidth: s.width,
								screenHeight: s.height,
								scale: s.scale,
							}),
						},
					],
				};
			} catch (err) {
				return { isError: true, content: [{ type: "text" as const, text: errorMessage(err) }] };
			}
		},
	);

	tool(
		server,
		"phone_tap",
		"Taps the phone screen at real screen pixels. Needs the owner to have allowed control.",
		{ x: z.number().nonnegative(), y: z.number().nonnegative() },
		async ({ x, y }) => {
			gate();
			await phone.tap(x, y);
			return { tapped: [x, y] };
		},
	);

	tool(
		server,
		"phone_swipe",
		"Swipes on the phone screen between two points in real screen pixels (scrolling: swipe up to see lower content).",
		{
			x1: z.number().nonnegative(),
			y1: z.number().nonnegative(),
			x2: z.number().nonnegative(),
			y2: z.number().nonnegative(),
			ms: z.number().int().min(50).max(5000).optional(),
		},
		async ({ x1, y1, x2, y2, ms }) => {
			gate();
			await phone.swipe(x1, y1, x2, y2, ms ?? 300);
			return { swiped: [x1, y1, x2, y2] };
		},
	);

	tool(
		server,
		"phone_type",
		"Types printable ASCII text into the focused field on the phone.",
		{ text: z.string().min(1).max(2000) },
		async ({ text }) => {
			gate();
			await phone.type(text);
			return { typed: text.length };
		},
	);

	tool(
		server,
		"phone_key",
		"Presses a key on the phone: back, home, enter, recents, power, wake, delete.",
		{ key: z.enum(Object.keys(KEYS) as [Key, ...Key[]]) },
		async ({ key }) => {
			gate();
			await phone.key(key);
			return { pressed: key };
		},
	);

	tool(
		server,
		"phone_launch",
		"Opens an app on the phone by package name, or by a name that matches exactly one installed package (e.g. 'line', 'ubereats').",
		{ app: z.string().min(2) },
		async ({ app }) => {
			gate();
			return { opened: await phone.launch(app) };
		},
	);

	tool(
		server,
		"phone_apps",
		"Installed package names on the phone, optionally filtered by a substring.",
		{ query: z.string().optional() },
		({ query }) => phone.packages(query),
	);
}
