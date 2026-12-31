import assert from "node:assert/strict";
import { test } from "node:test";

import { buildEnvelopeThumbnailKey } from "../services/storage-keys.ts";
import { browserCopyName, replacementPdfName } from "./keys.ts";

const ID = "3f0e9a2c-5b7d-4e1f-8a6b-0c9d8e7f6a5b";

test("a document that was never replaced keeps the first names", () => {
  for (const key of ["users/u/envelopes/e/original.pdf", "old/contract.pdf"]) {
    assert.equal(browserCopyName("e", key), "e");
  }

  assert.equal(
    buildEnvelopeThumbnailKey({
      envelopeId: "e",
      sourcePdfKey: "users/u/envelopes/e/original.pdf",
      userId: "u",
    }),
    "users/u/envelopes/e/thumbnail.jpg",
  );
});

test("each later file has a picture and a browser copy of its own", () => {
  const sourcePdfKey = `users/first/envelopes/e/${replacementPdfName(ID)}`;

  assert.equal(browserCopyName("e", sourcePdfKey), `e-${ID}`);
  assert.equal(
    buildEnvelopeThumbnailKey({ envelopeId: "e", sourcePdfKey, userId: "u" }),
    `users/first/envelopes/e/thumbnail-${ID}.jpg`,
  );
});
