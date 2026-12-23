import { existsSync } from "node:fs";
import type { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { secret } from "../../core/env.ts";
import { errorMessage } from "../../core/log.ts";
import type { BrainModule, Connection } from "../../core/module.ts";
import { tool } from "../../core/tool.ts";
import { actionCard } from "../../ui/blocks.ts";
import { empty, hero, html, page, pill, rows, section, stat, stats } from "../../ui/kit.ts";
import { actAdapters } from "./adapters.ts";
import { Phone, type PhoneStatus } from "./adb.ts";
import { checkAppleAccess } from "./apple.ts";
import { controlRemaining, requireControl, setControl } from "./control.ts";
import { realExec } from "./exec.ts";
import { assistantCommand, hermesRunner } from "./hermes.ts";
import { phoneTools, screenshot } from "./tools.ts";

/**
 * Act: the system's hands. Action adapters for messages, food, reminders, and the Mac's screen
 * (through a Hermes screen assistant), plus direct control of the Android phone over adb.
 */

const exec = realExec;
const phone = new Phone(exec, () => secret("PHONE_SERIAL"));
const adapters = actAdapters({ exec, phone, hermes: hermesRunner(exec) });

/** Every act adapter's approval rule is fixed (it ignores its params), so it can be shown up front. */
const waitsForApproval = (id: string) =>
	adapters.find((a) => a.id === id)?.needsApproval({} as never) ?? false;

async function tryStatus(): Promise<{ status: PhoneStatus | null; error: string | null }> {
	try {
		return { status: await phone.status(), error: null };
	} catch (err) {
		return { status: null, error: errorMessage(err) };
	}
}

async function phonePage(ctx: Ctx): Promise<string> {
	const { status, error } = await tryStatus();
	const today = ctx.today();
	const recent = ctx.actions.list(undefined, 8);
	const left = Math.ceil(controlRemaining(ctx.kv) / 60_000);
	const control = html`<div class="panel">
		<div class="finding-head"><span class="dot tone-${left > 0 ? "watch" : "neutral"}"></span><h3>${
			left > 0 ? `I can control the phone for ${left} more min` : "Phone control is off"
		}</h3></div>
		<p class="prose" style="margin:6px 0 0 17px">${
			left > 0
				? "Agents can tap, type, and open apps on the phone until then."
				: "Agents can look at the phone but not tap, type, or open apps until you allow it."
		}</p>
		<div class="finding-actions">${
			left > 0
				? html`<button class="button" data-post="/act/api/control" data-body='{"minutes":0}' data-reload>Stop</button>`
				: html`<button class="button primary" data-post="/act/api/control" data-body='{"minutes":30}' data-reload>Allow control for 30 minutes</button>`
		}</div>
	</div>`;
	// The full manual remote (ws-scrcpy) lives on another port of the same host; its URL is optional.
	const remoteUrl = secret("PHONE_REMOTE_URL");
	const body = html`
		${hero("Phone", { lede: "Your Android phone and the things I can do for you on it and on the Mac." })}
		${control}
		${
			status
				? stats([
						stat("Phone", status.model, { sub: status.serial, tone: "good" }),
						stat("Battery", status.battery === null ? "?" : `${status.battery}%`, {
							tone: (status.battery ?? 100) < 20 ? "alert" : "good",
						}),
						stat("Screen", status.screenOn ? "On" : "Off", {
							sub: `${status.size.width}×${status.size.height}`,
						}),
						stat("In front", status.foreground ?? "nothing", {}),
					])
				: html`<div class="panel"><p class="prose tone-alert">${error ?? "No phone"}</p></div>`
		}
		${
			status
				? section(
						"Screen",
						html`<div class="panel" style="text-align:center">
					<img id="phone-screen" class="preview" style="max-width:320px;cursor:pointer" src="/act/screen.png?t=${String(Date.now())}" alt="Phone screen" onclick="this.src='/act/screen.png?t='+Date.now()">
					<p class="muted small">Tap the picture to refresh.${remoteUrl ? html` <a class="section-link" href="${remoteUrl}">Full remote control</a>` : ""}</p>
				</div>`,
					)
				: ""
		}
		${section("Recent actions", recent.length ? recent.map((a) => actionCard(a, today)) : empty("No actions yet"), { href: "/actions", link: "All" })}
		${section(
			"What I can do",
			rows(
				adapters.map((a) => ({
					title: a.id,
					sub: a.description,
					right: waitsForApproval(a.id)
						? pill("Waits for you", "watch")
						: pill("Runs at once", "good"),
				})),
			),
		)}`;
	return page(ctx, { title: "Phone", active: "/act", body });
}

function connections(): Connection[] {
	return [
		{
			id: "android",
			label: "Android phone (adb over USB)",
			status: "available",
			detail:
				"Checked live on the Phone page. Used for SMS from its SIM and for direct screen control.",
			steps: [
				"Keep the phone plugged into the host Mac with USB debugging on.",
				"If several devices are attached, set `PHONE_SERIAL` in .env.",
			],
		},
		(() => {
			const cmd = assistantCommand();
			const ok = Boolean(cmd && existsSync(cmd));
			return {
				id: "screen-assistant",
				label: "Screen assistant (Hermes)",
				status: ok ? ("connected" as const) : ("available" as const),
				detail: ok
					? "Does LINE, WhatsApp, Safari, and Mac tasks through the screen."
					: "Set HERMES_ASSISTANT in .env to the command that runs a Hermes profile with computer use.",
			};
		})(),
		{
			id: "ubereats",
			label: "Uber Eats",
			status: "available",
			detail:
				"Ordered through Safari on the host Mac. Nothing is ordered until you approve the cart.",
			steps: [
				"Log in to ubereats.com in Safari on the host Mac and set the default delivery address.",
			],
		},
		{
			id: "apple",
			label: "Apple Reminders and Calendar",
			status: "available",
			detail: "Reminders and events sync to your iPhone through iCloud.",
			steps: [
				"Allow the automation prompt on the host Mac the first time a reminder or event is added.",
			],
		},
	];
}

export const actModule: BrainModule = {
	id: "act",
	title: "Phone",
	description:
		"Acts for the owner: LINE and WhatsApp messages, SMS from the Android phone, Uber Eats orders, reminders, calendar events, any task on the Mac's screen, and direct control of the Android phone.",
	icon: "phone",
	nav: 30,
	actions: () => adapters,
	tools: (server, ctx) => {
		phoneTools(server, phone, exec, () => requireControl(ctx.kv));
		tool(
			server,
			"apple_access_check",
			"Checks that the worker may control Reminders and Calendar, by reading one harmless value from each. The first run raises macOS permission prompts on the host Mac's screen; run it while the owner is there to click OK.",
			{},
			() => checkAppleAccess(exec),
		);
	},
	routes: (app: Hono, ctx: Ctx) => {
		app.get("/", async (c) => c.html(await phonePage(ctx)));
		app.post("/api/control", async (c) => {
			const { minutes } = z.object({ minutes: z.number() }).parse(await c.req.json());
			return c.json({ until: setControl(ctx.kv, minutes) });
		});
		app.get("/screen.png", async (c) => {
			const s = await screenshot(phone, exec);
			return c.body(new Uint8Array(s.png), 200, {
				"content-type": "image/png",
				"cache-control": "no-store",
			});
		});
	},
	connections: () => connections(),
	brief: async (ctx) => {
		const { status, error } = await tryStatus();
		const phoneLine = status
			? `Android phone ${status.model}: battery ${status.battery ?? "?"}%, screen ${status.screenOn ? "on" : "off"}, ${status.foreground ?? "no app"} in front.`
			: `Android phone unavailable: ${error}`;
		const recent = ctx.actions
			.list(undefined, 5)
			.map(
				(a) =>
					`- ${a.createdAt.slice(0, 10)} ${a.adapter} "${a.title}": ${a.status}${a.error ? ` (${a.error.slice(0, 120)})` : ""}`,
			);
		return `${phoneLine}\nLast actions:\n${recent.join("\n") || "none"}`;
	},
};
