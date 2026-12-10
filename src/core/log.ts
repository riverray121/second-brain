type Level = "debug" | "info" | "warn" | "error";

function write(level: Level, msg: string, data?: Record<string, unknown>): void {
	const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...data });
	if (level === "error" || level === "warn") console.error(line);
	else console.log(line);
}

export const log = {
	debug: (msg: string, data?: Record<string, unknown>) => {
		if (process.env.BRAIN_DEBUG) write("debug", msg, data);
	},
	info: (msg: string, data?: Record<string, unknown>) => write("info", msg, data),
	warn: (msg: string, data?: Record<string, unknown>) => write("warn", msg, data),
	error: (msg: string, data?: Record<string, unknown>) => write("error", msg, data),
};

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
