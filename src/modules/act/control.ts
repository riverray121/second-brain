import type { Kv } from "../../core/context.ts";

/**
 * The owner's gate on driving the phone. Input tools (tap, swipe, type, key, launch) work only
 * while the owner has allowed control from the /act page, because the phone is logged in to their
 * accounts and an input can send a message or pay.
 */

export const CONTROL_KEY = "act.controlUntil";
export const MAX_CONTROL_MINUTES = 120;

type Store = Pick<Kv, "get" | "set">;

/** Allows control for `minutes` from `now`; 0 stops it. Returns the expiry, or null when stopped. */
export function setControl(kv: Store, minutes: number, now = new Date()): string | null {
	if (!Number.isFinite(minutes) || minutes < 0 || minutes > MAX_CONTROL_MINUTES)
		throw new Error(`minutes must be 0 to ${MAX_CONTROL_MINUTES}`);
	const until = minutes === 0 ? null : new Date(now.getTime() + minutes * 60_000).toISOString();
	kv.set(CONTROL_KEY, until);
	return until;
}

/** Remaining allowed milliseconds; 0 when control is off. */
export function controlRemaining(kv: Store, now = new Date()): number {
	const until = kv.get<string | null>(CONTROL_KEY, null);
	return until ? Math.max(0, new Date(until).getTime() - now.getTime()) : 0;
}

export function requireControl(kv: Store, now = new Date()): void {
	if (controlRemaining(kv, now) > 0) return;
	throw new Error(
		`Phone control is off. Ask the owner to tap "Allow control" on the Phone page of the Second Brain app (/act), then try again. Reading the phone (phone_status, phone_screen, phone_apps) works without it.`,
	);
}
