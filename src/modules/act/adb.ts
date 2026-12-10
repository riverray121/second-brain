import type { Exec } from "./exec.ts";

/**
 * The Android phone on USB, through adb. `adb shell` joins its arguments into one command line for
 * the phone's shell, so every argument is single-quoted for that shell here, and only validated
 * values reach it.
 */

export const ADB = "/opt/homebrew/bin/adb";
const SMS_NUMBER = /^\+?[0-9]{3,15}$/;

/** Quotes one argument for the phone's POSIX shell. */
export function shQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function isSmsNumber(number: string): boolean {
	return SMS_NUMBER.test(number.replace(/[\s()-]/g, ""));
}

export function checkSmsNumber(number: string): string {
	if (!isSmsNumber(number)) throw new Error(`not a phone number: ${number}`);
	return number.replace(/[\s()-]/g, "");
}

/** Arguments for `adb` that send one SMS through the bridge's content provider. */
export function smsArgs(serial: string, number: string, text: string): string[] {
	const n = checkSmsNumber(number);
	const b64 = Buffer.from(text, "utf8").toString("base64");
	return shellArgs(serial, [
		"content",
		"call",
		"--uri",
		"content://smsbridge",
		"--method",
		"send",
		"--arg",
		n,
		"--extra",
		`b:s:${b64}`,
	]);
}

export function shellArgs(serial: string, words: string[]): string[] {
	return ["-s", serial, "shell", ...words.map(shQuote)];
}

/**
 * Text for `input text`: printable ASCII only (the command cannot type anything else), with
 * spaces as `%s`, which is how `input` reads a space.
 */
export function inputText(text: string): string {
	if (!/^[\x20-\x7e]*$/.test(text))
		throw new Error(
			"phone_type types printable ASCII only; for other text, paste it on the phone or use phone_tap on its keyboard",
		);
	return text.replace(/ /g, "%s");
}

export const KEYS = {
	back: "KEYCODE_BACK",
	home: "KEYCODE_HOME",
	enter: "KEYCODE_ENTER",
	recents: "KEYCODE_APP_SWITCH",
	power: "KEYCODE_POWER",
	wake: "KEYCODE_WAKEUP",
	delete: "KEYCODE_DEL",
} as const;
export type Key = keyof typeof KEYS;

export interface PhoneStatus {
	serial: string;
	model: string;
	battery: number | null;
	screenOn: boolean;
	foreground: string | null;
	size: { width: number; height: number };
}

export class Phone {
	readonly exec: Exec;
	readonly serialHint: () => string | undefined;

	constructor(exec: Exec, serialHint: () => string | undefined) {
		this.exec = exec;
		this.serialHint = serialHint;
	}

	/** The configured device, or the only attached one. */
	async serial(): Promise<string> {
		const hint = this.serialHint();
		const { stdout } = await this.exec(ADB, ["devices"], { timeoutMs: 15_000 });
		const ready = stdout
			.toString("utf8")
			.split("\n")
			.slice(1)
			.map((l) => l.trim().split(/\s+/))
			.filter((p) => p[1] === "device")
			.map((p) => p[0] as string);
		if (hint) {
			if (!ready.includes(hint)) throw new Error(`phone ${hint} (PHONE_SERIAL) is not attached`);
			return hint;
		}
		if (ready.length === 0) throw new Error("no Android phone is attached over adb");
		if (ready.length > 1)
			throw new Error(
				`several phones are attached (${ready.join(", ")}); set PHONE_SERIAL in .env`,
			);
		return ready[0] as string;
	}

	async shell(words: string[], timeoutMs = 30_000): Promise<string> {
		const { stdout } = await this.exec(ADB, shellArgs(await this.serial(), words), { timeoutMs });
		return stdout.toString("utf8");
	}

	async status(): Promise<PhoneStatus> {
		const serial = await this.serial();
		const sh = async (words: string[]) =>
			(await this.exec(ADB, shellArgs(serial, words), { timeoutMs: 15_000 })).stdout.toString(
				"utf8",
			);
		const [model, battery, power, activities, size] = await Promise.all([
			sh(["getprop", "ro.product.model"]),
			sh(["dumpsys", "battery"]),
			sh(["dumpsys", "power"]),
			sh(["dumpsys", "activity", "activities"]),
			sh(["wm", "size"]),
		]);
		return {
			serial,
			model: model.trim(),
			battery: Number(/level:\s*(\d+)/.exec(battery)?.[1] ?? Number.NaN) || null,
			screenOn: /mWakefulness=Awake|Display Power: state=ON/.test(power),
			foreground: foregroundApp(activities),
			size: screenSize(size),
		};
	}

	/** PNG of the screen, as the phone captured it. */
	async screencap(): Promise<Buffer> {
		const serial = await this.serial();
		const { stdout } = await this.exec(ADB, ["-s", serial, "exec-out", "screencap", "-p"], {
			timeoutMs: 30_000,
		});
		if (stdout.subarray(1, 4).toString("ascii") !== "PNG")
			throw new Error("screencap did not return a PNG (is the screen locked by a secure app?)");
		return stdout;
	}

	async size(): Promise<{ width: number; height: number }> {
		return screenSize(await this.shell(["wm", "size"]));
	}

	tap(x: number, y: number): Promise<string> {
		return this.shell(["input", "tap", String(Math.round(x)), String(Math.round(y))]);
	}

	swipe(x1: number, y1: number, x2: number, y2: number, ms: number): Promise<string> {
		return this.shell([
			"input",
			"swipe",
			...[x1, y1, x2, y2, ms].map((n) => String(Math.round(n))),
		]);
	}

	type(text: string): Promise<string> {
		return this.shell(["input", "text", inputText(text)]);
	}

	key(k: Key): Promise<string> {
		return this.shell(["input", "keyevent", KEYS[k]]);
	}

	async packages(query?: string): Promise<string[]> {
		const out = await this.shell(["pm", "list", "packages"]);
		const all = out
			.split("\n")
			.map((l) => l.trim().replace(/^package:/, ""))
			.filter(Boolean)
			.sort();
		return query ? all.filter((p) => p.toLowerCase().includes(query.toLowerCase())) : all;
	}

	/** Opens an app by exact package name, or by the one package matching a name. */
	async launch(nameOrPackage: string): Promise<string> {
		const pkgs = await this.packages();
		let pkg = pkgs.find((p) => p === nameOrPackage);
		if (!pkg) {
			const matches = pkgs.filter((p) =>
				p.toLowerCase().includes(nameOrPackage.toLowerCase().replace(/\s+/g, "")),
			);
			if (matches.length !== 1)
				throw new Error(
					matches.length
						? `"${nameOrPackage}" matches several apps: ${matches.join(", ")}`
						: `no installed app matches "${nameOrPackage}"; use phone_apps to list them`,
				);
			pkg = matches[0] as string;
		}
		const out = await this.shell([
			"monkey",
			"-p",
			pkg,
			"-c",
			"android.intent.category.LAUNCHER",
			"1",
		]);
		if (/No activities found/.test(out)) throw new Error(`${pkg} has no launcher activity`);
		return pkg;
	}

	async sendSms(number: string, text: string): Promise<void> {
		const { stdout, stderr } = await this.exec(ADB, smsArgs(await this.serial(), number, text), {
			timeoutMs: 90_000,
		});
		const out = stdout.toString("utf8") + stderr;
		if (/Exception|Error/.test(out)) throw new Error(`sms send failed: ${out.trim()}`);
	}
}

export function foregroundApp(activities: string): string | null {
	const m =
		/(?:topResumedActivity|mResumedActivity|mFocusedActivity)[^\n]*?\s([\w.]+)\/([\w.$]+)/.exec(
			activities,
		);
	return m?.[1] ?? null;
}

export function screenSize(wmSize: string): { width: number; height: number } {
	const all = [...wmSize.matchAll(/(\d+)x(\d+)/g)];
	const m = all.at(-1);
	if (!m) throw new Error(`cannot read screen size from: ${wmSize.trim()}`);
	return { width: Number(m[1]), height: Number(m[2]) };
}
