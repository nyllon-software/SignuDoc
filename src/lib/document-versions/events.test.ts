import assert from "node:assert/strict";
import { test } from "node:test";

import { isReplacementOfDraft, sinceLastReplacement } from "./events.ts";

test("only what happened since the last replacement is about the document there is", () => {
  const events = [
    "sent",
    "consented",
    "document_replaced",
    "viewed",
    "document_replaced",
    "consented",
  ].map((event) => ({ event }));

  assert.deepEqual(sinceLastReplacement(events), [{ event: "consented" }]);
  assert.deepEqual(sinceLastReplacement(events.slice(0, 2)), [
    { event: "sent" },
    { event: "consented" },
  ]);
});

test("webhooks hear of a document replaced while it was out, and not of a draft's", () => {
  assert.equal(isReplacementOfDraft("document_replaced", {}), true);
  assert.equal(isReplacementOfDraft("document_replaced", null), true);
  assert.equal(
    isReplacementOfDraft("document_replaced", { whileSent: true }),
    false,
  );
  assert.equal(isReplacementOfDraft("sent", {}), false);
});
