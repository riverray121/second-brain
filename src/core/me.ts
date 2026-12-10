import { z } from "zod";
import type { Ontology } from "./ontology.ts";
import { nowIso } from "./time.ts";

/**
 * The owner, as one entity (`person:me`). Structured fields that several modules need live here;
 * anything else the owner tells the system is a dated free-text fact.
 */
export const Me = z.object({
	name: z.string().optional(),
	birthDate: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional(),
	sex: z.enum(["male", "female"]).optional(),
	heightCm: z.number().positive().optional(),
	/** Where the owner lives now, e.g. "Lisbon, Portugal". */
	location: z.string().optional(),
	/** Citizenships, for tax rules, e.g. ["US"]. */
	citizenships: z.array(z.string()).optional(),
	goals: z.array(z.object({ area: z.string(), goal: z.string(), since: z.string() })).optional(),
	facts: z.array(z.object({ text: z.string(), at: z.string() })).optional(),
});
export type Me = z.infer<typeof Me>;

export const ME_ID = "person:me";

export function getMe(onto: Ontology): Me {
	const e = onto.get(ME_ID);
	return e ? Me.parse(e.props) : {};
}

export function updateMe(onto: Ontology, patch: Partial<Me>): Me {
	const next = Me.parse({ ...getMe(onto), ...patch });
	onto.upsert({
		type: "person",
		key: "me",
		title: next.name ?? "Me",
		props: next,
		source: "owner",
	});
	return next;
}

export function addFact(onto: Ontology, text: string): Me {
	const me = getMe(onto);
	return updateMe(onto, { facts: [...(me.facts ?? []), { text, at: nowIso() }] });
}
