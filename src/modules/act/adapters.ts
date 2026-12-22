import { z } from "zod";
import type { ActionAdapter } from "../../core/actions.ts";
import type { Phone } from "./adb.ts";
import { isSmsNumber } from "./adb.ts";
import { EVENT_SCRIPT, eventArgv, osascript, REMINDER_SCRIPT, reminderArgv } from "./apple.ts";
import type { Exec } from "./exec.ts";
import type { RunHermes } from "./hermes.ts";
import {
	browseInstruction,
	cartSummary,
	ceilingFor,
	checkoutInstruction,
	parseCart,
} from "./ubereats.ts";

export interface ActDeps {
	exec: Exec;
	phone: Phone;
	hermes: RunHermes;
}

/** One line of plain text: Hermes reads it inside an instruction, so it cannot add lines of its own. */
const OneLine = z
	.string()
	.min(2)
	.max(200)
	.regex(/^[^\p{Cc}\u2028\u2029]+$/u, "one line, no control characters");

const always = () => true;
const never = () => false;

const LocalDate = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?$/)
	.describe("Local time, YYYY-MM-DD or YYYY-MM-DDTHH:MM");

function adapter<S extends z.ZodType>(a: ActionAdapter<S>): ActionAdapter {
	return a as unknown as ActionAdapter;
}

export function messageInstruction(app: "LINE" | "WhatsApp", to: string, text: string): string {
	return `Send one message on ${app}.

Recipient: ${to}
Message, exactly as written between the lines:
---
${text}
---

Open ${app}, find the chat with this recipient (search by name), and send the message exactly as written: no additions, no translation, no edits. If no chat matches the name, or several do, send nothing and say so. Then confirm the recipient's name as shown in ${app} and that it was sent.

${app === "LINE" ? "Opening a LINE chat marks its messages as read for the sender, so the owner looks as if he read them and did not answer. Open only a chat an agent started or the owner named for this task. Find it by search or a line:// link, never by clicking through the chat list, and never open, click into or scroll any other chat. Before LINE comes to the front and before you leave it, select the owner's own Keep memo chat (Keep筆記) so no other chat stays open; if there is none, close the open chat or minimize LINE. Read the chat list's previews only when the owner asks you to check his new messages, without clicking a row." : "Open no chat but this recipient's."}`;
}

export function actAdapters(d: ActDeps): ActionAdapter[] {
	return [
		adapter({
			id: "mac.task",
			description:
				"Any task on the owner's Mac, done by the screen assistant: Safari, LINE, WhatsApp, Finder, any app (never Chrome). Give a complete instruction. Always waits for approval.",
			params: z.object({ instruction: z.string().min(5) }),
			needsApproval: always,
			run: async (p) => ({
				summary: await d.hermes(p.instruction, 900, { label: "Mac task", message: false }),
			}),
		}),
		adapter({
			id: "line.send",
			description:
				"Sends exactly this text to one LINE contact, by name. Always waits for approval.",
			params: z.object({ to: z.string().min(1), text: z.string().min(1) }),
			needsApproval: always,
			run: async (p) => ({
				summary: await d.hermes(messageInstruction("LINE", p.to, p.text), 600, {
					label: "Send a LINE message",
					message: true,
				}),
			}),
		}),
		adapter({
			id: "whatsapp.send",
			description:
				"Sends exactly this text to one WhatsApp contact, by name. Always waits for approval.",
			params: z.object({ to: z.string().min(1), text: z.string().min(1) }),
			needsApproval: always,
			run: async (p) => ({
				summary: await d.hermes(messageInstruction("WhatsApp", p.to, p.text), 600, {
					label: "Send a WhatsApp message",
					message: true,
				}),
			}),
		}),
		adapter({
			id: "phone.sms",
			description:
				"Sends an SMS from the Android phone's SIM to a phone number. Always waits for approval.",
			params: z.object({
				number: z
					.string()
					.refine(isSmsNumber, "digits with an optional leading +, 3 to 15 of them"),
				text: z.string().min(1).max(1000),
			}),
			needsApproval: always,
			run: async (p) => {
				await d.phone.sendSms(p.number, p.text);
				return { summary: `Sent SMS to ${p.number}.` };
			},
		}),
		adapter({
			id: "ubereats.browse",
			description:
				"Finds food on Uber Eats for a request and builds the cart without ordering, then proposes the checkout for approval with the exact items and total. Runs at once; spends nothing.",
			params: z.object({
				request: OneLine.describe("What to eat, one line, e.g. 'pad thai, not too spicy'"),
				budget: z.number().positive().optional().describe("Max total in the local currency"),
				deliverBy: OneLine.optional().describe("Latest arrival, e.g. '19:30'"),
			}),
			needsApproval: never,
			run: async (p) => {
				const reply = await d.hermes(browseInstruction(p), 900, {
					label: "Build an Uber Eats cart",
					message: false,
				});
				const cart = parseCart(reply);
				if (p.budget && cart.total > p.budget)
					throw new Error(
						`the best cart costs ${cart.total} ${cart.currency}, over the budget of ${p.budget}`,
					);
				const summary = cartSummary(cart);
				return {
					summary: `Cart ready, not ordered:\n${summary}`,
					detail: cart,
					followUp: {
						adapter: "ubereats.checkout",
						title: `Order ${cart.restaurant}: ${cart.total} ${cart.currency}, ETA ${cart.eta}`,
						params: { cartSummary: summary, maxTotal: ceilingFor(cart.total) },
					},
				};
			},
		}),
		adapter({
			id: "ubereats.checkout",
			description:
				"Places the Uber Eats order already in the cart, only if it matches the approved cart and costs at most maxTotal. Always waits for approval. Normally proposed by ubereats.browse.",
			params: z.object({ cartSummary: z.string().min(5), maxTotal: z.number().positive() }),
			needsApproval: always,
			run: async (p) => {
				const reply = await d.hermes(checkoutInstruction(p), 600, {
					label: "Place an Uber Eats order",
					message: false,
				});
				if (/NOT ORDERED:/.test(reply)) throw new Error(reply);
				if (!/ORDERED:/.test(reply))
					throw new Error(`no order confirmation in the reply: ${reply}`);
				return { summary: reply };
			},
		}),
		adapter({
			id: "reminders.add",
			description:
				"Adds a reminder to Apple Reminders (syncs to the owner's iPhone). Runs at once.",
			params: z.object({
				title: z.string().min(1),
				due: LocalDate.optional(),
				notes: z.string().optional(),
				list: z.string().optional().describe("Reminders list name; default list when omitted"),
			}),
			needsApproval: never,
			run: async (p) => {
				const list = await osascript(d.exec, REMINDER_SCRIPT, reminderArgv(p));
				return {
					summary: `Reminder "${p.title}" added to ${list}${p.due ? `, due ${p.due}` : ""}.`,
				};
			},
		}),
		adapter({
			id: "calendar.add",
			description:
				"Adds an event to Apple Calendar (first writable calendar; syncs to the iPhone). End defaults to one hour after start. Runs at once.",
			params: z.object({
				title: z.string().min(1),
				start: LocalDate,
				end: LocalDate.optional(),
				location: z.string().optional(),
				notes: z.string().optional(),
			}),
			needsApproval: never,
			run: async (p) => {
				const cal = await osascript(d.exec, EVENT_SCRIPT, eventArgv(p));
				return { summary: `Event "${p.title}" on ${p.start} added to ${cal}.` };
			},
		}),
	];
}
