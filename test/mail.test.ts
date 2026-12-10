import assert from "node:assert/strict";
import { test } from "node:test";
import { worthKeeping } from "../src/modules/mail/index.ts";

test("mail keeps documents and skips logos and unknown types", () => {
	assert.equal(worthKeeping({ filename: "statement.pdf", size: 120_000 }), true);
	assert.equal(worthKeeping({ filename: "對帳單.PDF", size: 90_000 }), true);
	assert.equal(worthKeeping({ filename: "logo.png", size: 4_000 }), false);
	assert.equal(worthKeeping({ filename: "scan.jpg", size: 900_000 }), true);
	assert.equal(worthKeeping({ filename: "invite.ics", size: 2_000 }), false);
	assert.equal(worthKeeping({ filename: "huge.pdf", size: 60 * 1024 * 1024 }), false);
});
