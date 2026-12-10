import type { Asset, Classified } from "./helper.ts";

/** Which photos are worth filing, from PhotoKit's metadata and Vision's labels. Pure functions. */

export type Kind = "food" | "document";

/** Still photos only; screenshots and videos are left alone. */
export function isCandidate(a: Asset): boolean {
	return !a.video && !a.screenshot;
}

/** Vision labels that mean a plate or a dish; `food` is the parent label Vision adds to most of them. */
const FOOD = new Set([
	"food",
	"dessert",
	"meat",
	"seafood",
	"sushi",
	"pizza",
	"salad",
	"soup",
	"sandwich",
	"hamburger",
	"bread",
	"cake",
	"pancake",
	"oatmeal",
	"meatball",
	"rice",
	"vegetable",
	"fruit",
]);
const DOCUMENT = new Set(["document", "receipt", "printed_page", "handwriting", "newspaper"]);
/** Labels Vision gives alongside `document` to things that are not paperwork. */
const NOT_PAPER = ["screenshot", "sign", "map"];

const FOOD_CONFIDENCE = 0.35;
const DOCUMENT_CONFIDENCE = 0.3;
/** A paper document carries readable text; a poster or a book cover carries little. */
const DOCUMENT_MIN_TEXT = 60;

/** What a photo is worth filing as; null for an ordinary photo. */
export function decide(
	c: Pick<Classified, "labels" | "textChars">,
): { kind: Kind; label: string } | null {
	const conf = (id: string) => c.labels.find((l) => l.id === id)?.confidence ?? 0;
	const best = (set: Set<string>, min: number) =>
		c.labels
			.filter((l) => set.has(l.id) && l.confidence >= min)
			.sort((a, b) => b.confidence - a.confidence)[0];
	const doc = best(DOCUMENT, DOCUMENT_CONFIDENCE);
	// A photo of a monitor scores `screenshot` as high as `document`; a sign or a map scores its own label.
	const paper = doc && NOT_PAPER.every((id) => conf(id) < 0.9 * doc.confidence);
	if (doc && paper && c.textChars >= DOCUMENT_MIN_TEXT) return { kind: "document", label: doc.id };
	const food = best(FOOD, FOOD_CONFIDENCE);
	return food ? { kind: "food", label: food.id } : null;
}
