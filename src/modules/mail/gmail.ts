import { z } from "zod";
import { secret } from "../../core/env.ts";

/** A minimal read-only Gmail REST client: search messages and download attachments. */

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

let cached: { token: string; until: number } | null = null;

export function gmailReady(): boolean {
	return Boolean(
		secret("GMAIL_CLIENT_ID") && secret("GMAIL_CLIENT_SECRET") && secret("GMAIL_REFRESH_TOKEN"),
	);
}

async function accessToken(): Promise<string> {
	if (cached && cached.until > Date.now() + 60_000) return cached.token;
	const res = await fetch("https://oauth2.googleapis.com/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: secret("GMAIL_CLIENT_ID") ?? "",
			client_secret: secret("GMAIL_CLIENT_SECRET") ?? "",
			refresh_token: secret("GMAIL_REFRESH_TOKEN") ?? "",
			grant_type: "refresh_token",
		}),
		signal: AbortSignal.timeout(20_000),
	});
	if (!res.ok) throw new Error(`gmail token refresh ${res.status}: ${await res.text()}`);
	const body = z
		.object({ access_token: z.string(), expires_in: z.number() })
		.parse(await res.json());
	cached = { token: body.access_token, until: Date.now() + body.expires_in * 1000 };
	return cached.token;
}

async function get<T extends z.ZodType>(path: string, schema: T): Promise<z.infer<T>> {
	const res = await fetch(`${API}${path}`, {
		headers: { authorization: `Bearer ${await accessToken()}` },
		signal: AbortSignal.timeout(60_000),
	});
	if (!res.ok)
		throw new Error(
			`gmail ${path.split("?")[0]} ${res.status}: ${(await res.text()).slice(0, 300)}`,
		);
	return schema.parse(await res.json());
}

export async function searchMessages(query: string, max: number): Promise<string[]> {
	const ids: string[] = [];
	let page: string | undefined;
	while (ids.length < max) {
		const r = await get(
			`/messages?q=${encodeURIComponent(query)}&maxResults=${Math.min(100, max - ids.length)}${page ? `&pageToken=${page}` : ""}`,
			z.object({
				messages: z.array(z.object({ id: z.string() })).optional(),
				nextPageToken: z.string().optional(),
			}),
		);
		ids.push(...(r.messages ?? []).map((m) => m.id));
		page = r.nextPageToken;
		if (!page) break;
	}
	return ids;
}

interface Part {
	filename?: string;
	mimeType?: string;
	body?: { attachmentId?: string; size?: number };
	parts?: Part[];
}
const PartSchema: z.ZodType<Part> = z.lazy(() =>
	z.object({
		filename: z.string().optional(),
		mimeType: z.string().optional(),
		body: z.object({ attachmentId: z.string().optional(), size: z.number().optional() }).optional(),
		parts: z.array(PartSchema).optional(),
	}),
);

export interface MessageInfo {
	id: string;
	from: string;
	subject: string;
	date: string;
	attachments: { filename: string; mimeType: string; attachmentId: string; size: number }[];
}

export async function message(id: string): Promise<MessageInfo> {
	const m = await get(
		`/messages/${id}?format=full`,
		z.object({
			id: z.string(),
			internalDate: z.string(),
			payload: z.object({
				headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
				parts: z.array(PartSchema).optional(),
				filename: z.string().optional(),
				mimeType: z.string().optional(),
				body: z
					.object({ attachmentId: z.string().optional(), size: z.number().optional() })
					.optional(),
			}),
		}),
	);
	const header = (n: string) =>
		m.payload.headers?.find((h) => h.name.toLowerCase() === n)?.value ?? "";
	const attachments: MessageInfo["attachments"] = [];
	const walk = (p: Part) => {
		if (p.filename && p.body?.attachmentId)
			attachments.push({
				filename: p.filename,
				mimeType: p.mimeType ?? "",
				attachmentId: p.body.attachmentId,
				size: p.body.size ?? 0,
			});
		for (const c of p.parts ?? []) walk(c);
	};
	walk(m.payload);
	return {
		id: m.id,
		from: header("from"),
		subject: header("subject"),
		date: new Date(Number(m.internalDate)).toISOString(),
		attachments,
	};
}

export async function attachment(messageId: string, attachmentId: string): Promise<Buffer> {
	const r = await get(
		`/messages/${messageId}/attachments/${attachmentId}`,
		z.object({ data: z.string() }),
	);
	return Buffer.from(r.data, "base64url");
}
