import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Hono } from "hono";
import type { z } from "zod";
import type { ActionAdapter } from "./actions.ts";
import type { Ctx } from "./context.ts";
import type { Migration } from "./db.ts";
import type { Job } from "./scheduler.ts";
import type { Doc } from "./vault.ts";

/**
 * The module contract. A module is one area of the owner's life (health, finance, journal) or one
 * capability (actions). Modules never import each other: they share only the ontology, the vault,
 * insights, and actions through `Ctx`. Removing a module from `config/brain.yaml` stops it without
 * touching its data; replacing one means writing a new module against the same ontology types, and
 * `rebuild` rederives its rows from the raw layer.
 */
export interface BrainModule {
	id: string;
	title: string;
	/** One sentence: what this module watches. Shown to the owner and to agents. */
	description: string;
	/** Name of an icon in the web UI's icon set. */
	icon: string;
	/** Position in navigation; lower first. Omit to stay out of navigation. */
	nav?: number;

	migrations?: Migration[];
	jobs?: (ctx: Ctx) => Job[];
	actions?: (ctx: Ctx) => ActionAdapter[];
	/** Deterministic importers tried before any model reads a file (exports, CSVs with known shapes). */
	handlers?: (ctx: Ctx) => FileHandler[];
	/** Document kinds this module understands and how to turn each into ontology rows. */
	extractors?: (ctx: Ctx) => Extractor[];
	tools?: (server: McpServer, ctx: Ctx) => void;
	/** Pages, mounted at `/<id>`, plus any webhook endpoints under `/<id>/...`. */
	routes?: (app: Hono, ctx: Ctx) => void;
	home?: (ctx: Ctx) => Promise<HomeCard | null>;
	/** The module's current state in plain text, for agents and the weekly digest. Short and dated. */
	brief?: (ctx: Ctx) => Promise<string>;
	/** Connections this module can use, and whether each is working. */
	connections?: (ctx: Ctx) => Connection[];
	/**
	 * Daily series this module can offer for cross-domain pattern finding, e.g. `sleep_hours` or
	 * `dining_spend`, one value per local day, each with a plain label.
	 */
	dailySeries?: (ctx: Ctx, from: string, to: string) => DailySeries[];
	/** Deletes this module's derived rows and rederives them from `raw` and the vault. */
	rebuild?: (ctx: Ctx) => Promise<string>;
}

export interface FileHandler {
	id: string;
	match: (doc: Doc) => boolean;
	/** Imports the file. Returns what the document is. */
	handle: (doc: Doc) => Promise<{
		kind: string;
		domain: string;
		title: string;
		summary: string;
		docDate?: string | null;
	}>;
}

export interface Extractor<S extends z.ZodType = z.ZodType> {
	/** Document kind, e.g. `lab_report`. Unique across modules. */
	kind: string;
	domain: string;
	/** How to recognize it, for the classifier. */
	description: string;
	/** Instructions for reading this kind of document. */
	prompt: string;
	schema: S;
	/** Writes the extracted data into the ontology. Returns a one-line summary. */
	apply: (doc: Doc, data: z.infer<S>) => Promise<string>;
}

export type Tone = "good" | "watch" | "alert" | "neutral" | "accent";

export interface HomeCard {
	title: string;
	href: string;
	/** The one number or phrase that matters, e.g. "7h 12m" or "$1,240 left". */
	headline: string;
	detail?: string;
	tone?: Tone;
	/** Recent values for a sparkline, oldest first. */
	spark?: number[];
}

export interface Connection {
	id: string;
	label: string;
	status: "connected" | "available" | "error";
	detail: string;
	/** What the owner does to connect it, in order. */
	steps?: string[];
}

export interface DailySeries {
	/** snake_case, unique within the module, e.g. `sleep_hours`. */
	id: string;
	label: string;
	unit: string;
	points: { day: string; value: number }[];
}
