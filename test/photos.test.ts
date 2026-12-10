import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decide, isCandidate } from "../src/modules/photos/decide.ts";
import type { Asset, Library } from "../src/modules/photos/helper.ts";
import {
	importRange,
	localTime,
	noteFor,
	photosModule,
	scan,
} from "../src/modules/photos/index.ts";
import { testKernel } from "./helpers.ts";

test("vision labels decide food, paper documents, and ordinary photos", () => {
	const d = (labels: [string, number][], textChars = 0) =>
		decide({ labels: labels.map(([id, confidence]) => ({ id, confidence })), textChars });
	assert.deepEqual(
		d([
			["food", 0.8],
			["soup", 0.6],
		]),
		{ kind: "food", label: "food" },
	);
	assert.deepEqual(d([["receipt", 0.7]], 300), { kind: "document", label: "receipt" });
	assert.equal(d([["document", 0.7]], 10), null, "too little text");
	assert.equal(
		d(
			[
				["document", 0.95],
				["screenshot", 0.95],
			],
			840,
		),
		null,
		"a photo of a monitor",
	);
	assert.equal(
		d(
			[
				["document", 0.35],
				["sign", 0.45],
			],
			500,
		),
		null,
		"a sign",
	);
	assert.equal(
		d([
			["food", 0.2],
			["sky", 0.9],
		]),
		null,
	);
	assert.equal(d([["rice_field", 0.9]]), null, "exact labels only");
});

test("screenshots and videos are not candidates", () => {
	const a = { id: "x", taken: 0, filename: "IMG_1.HEIC", screenshot: false, video: false };
	assert.equal(isCandidate(a), true);
	assert.equal(isCandidate({ ...a, screenshot: true }), false);
	assert.equal(isCandidate({ ...a, video: true }), false);
});

test("times and notes use the owner's zone", () => {
	const unix = Date.parse("2026-12-10T04:31:00Z") / 1000;
	assert.equal(localTime(unix, "Asia/Singapore"), "2026-12-10 12:31");
	assert.match(
		noteFor("2026-12-10 12:31", "food", "soup"),
		/taken 2026-12-10 12:31; Vision found "soup"/,
	);
});

/** A fake library: assets by id, and the kind each one's classification decides. */
function fakeLibrary(
	assets: Asset[],
	kinds: Record<string, "food" | "document" | "broken">,
	calls: { since: number[]; exported: string[] },
): Library {
	return {
		recent: async (since, max) => {
			calls.since.push(since);
			return assets.filter((a) => a.taken > since).slice(0, max);
		},
		export: async (dir, ids) => {
			calls.exported.push(...ids);
			const out = new Map<string, { path: string } | { error: string }>();
			for (const id of ids) {
				if (kinds[id] === "broken") {
					out.set(id, { error: "iCloud download failed" });
					continue;
				}
				const path = join(dir, `${id}.jpeg`);
				writeFileSync(path, `image ${id}`);
				out.set(id, { path });
			}
			return out;
		},
		classify: async (paths) =>
			paths.map((path) => {
				const id = Object.keys(kinds).find((k) => path.endsWith(`${k}.jpeg`));
				const kind = id ? kinds[id] : undefined;
				const labels =
					kind === "food"
						? [{ id: "food", confidence: 0.9 }]
						: kind === "document"
							? [{ id: "receipt", confidence: 0.8 }]
							: [{ id: "dog", confidence: 0.9 }];
				return { path, labels, textChars: kind === "document" ? 400 : 0, error: null };
			}),
	};
}

const NOW = new Date("2026-12-10T13:00:00Z");
const at = (iso: string) => Date.parse(iso) / 1000;
const asset = (id: string, iso: string, extra: Partial<Asset> = {}): Asset => ({
	id,
	taken: at(iso),
	filename: `${id}.HEIC`,
	screenshot: false,
	video: false,
	...extra,
});

test("a scan files food and documents once, skips the rest, and moves the watermark", async () => {
	const k = testKernel([photosModule]);
	const assets = [
		asset("OLD", "2026-12-01T04:00:00Z"),
		asset("FOOD", "2026-12-10T04:30:00Z"),
		asset("DOG", "2026-12-10T05:00:00Z"),
		asset("SHOT", "2026-12-10T06:00:00Z", { screenshot: true }),
		asset("DOC", "2026-12-10T10:00:00Z"),
		asset("BROKEN", "2026-12-10T11:00:00Z"),
	];
	const calls = { since: [] as number[], exported: [] as string[] };
	const lib = fakeLibrary(assets, { FOOD: "food", DOC: "document", BROKEN: "broken" }, calls);
	assert.equal(
		await scan(k.ctx, lib, NOW),
		"looked at 4 new photo(s), filed 2 (1 food), 1 unreadable",
	);
	assert.equal(
		calls.since[0],
		NOW.getTime() / 1000 - 3 * 86_400,
		"first run looks back three days",
	);
	assert.ok(!calls.exported.includes("OLD") && !calls.exported.includes("SHOT"));
	const docs = k.ctx.vault.list();
	assert.equal(docs.length, 2);
	assert.ok(
		docs.some(
			(d) =>
				d.filename === "FOOD.jpeg" && d.origin === "photos" && d.note?.includes("2026-12-10 12:30"),
		),
	);
	assert.equal(k.ctx.kv.get("photos.watermark", 0), at("2026-12-10T11:00:00Z"));
	calls.exported.length = 0;
	assert.equal(await scan(k.ctx, lib, NOW), "no new photos");
	assert.equal(calls.exported.length, 0);
});

test("an import keeps one kind and only the asked days", async () => {
	const k = testKernel([photosModule]);
	const assets = [
		asset("FOOD", "2026-11-02T04:30:00Z"),
		asset("DOC", "2026-11-03T10:00:00Z"),
		asset("LATE", "2026-12-02T10:00:00Z"),
	];
	const calls = { since: [] as number[], exported: [] as string[] };
	const lib = fakeLibrary(assets, { FOOD: "food", DOC: "document", LATE: "document" }, calls);
	assert.match(
		await importRange(k.ctx, lib, "2026-11-01", "2026-11-30", "document"),
		/looked at 2 .* filed 1/,
	);
	assert.deepEqual(
		k.ctx.vault.list().map((d) => d.filename),
		["DOC.jpeg"],
	);
	assert.ok(!calls.exported.includes("LATE"));
});
