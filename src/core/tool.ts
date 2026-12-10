import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import { errorMessage } from "./log.ts";

/**
 * Registers an MCP tool whose handler returns plain data; the data is sent as JSON text. A thrown
 * error becomes a tool error with its message, so the calling model can correct itself.
 */
export function tool<S extends z.ZodRawShape>(
	server: McpServer,
	name: string,
	description: string,
	shape: S,
	fn: (args: z.infer<z.ZodObject<S>>) => unknown,
): void {
	server.registerTool(name, { description, inputSchema: shape }, (async (args: never) => {
		try {
			const out = await fn(args);
			return {
				content: [
					{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 1) },
				],
			};
		} catch (err) {
			return { isError: true, content: [{ type: "text", text: errorMessage(err) }] };
		}
	}) as never);
}
