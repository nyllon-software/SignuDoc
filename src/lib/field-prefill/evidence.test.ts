import assert from "node:assert/strict";
import test from "node:test";

import { describePrefillEvidence, describeSignedPrefills } from "./evidence.ts";

test("a signature records which fields the sender had filled in, never the text", () => {
  const recorded = describeSignedPrefills(
    [
      {
        id: "a",
        label: "Company name",
        locked: true,
        page: 1,
        prefill: "Acme",
        type: "text",
      },
      { id: "b", label: "Term", page: 1, prefill: "2 years", type: "text" },
      { id: "c", label: "Notes", page: 2, prefill: "None", type: "text" },
      { id: "d", page: 3, prefill: "Clause 4", type: "text" },
      { id: "e", label: "Title", page: 1, type: "text" },
      { id: "f", page: 1, type: "signature" },
    ],
    new Map([
      ["a", { value: "Acme" }],
      ["b", { value: "3 years" }],
      ["c", { value: null }],
      ["d", { value: "Clause 4" }],
      ["e", { value: "Director" }],
    ]),
  );

  assert.deepEqual(recorded, [
    { changed: false, label: "Company name", locked: true, page: 1 },
    { changed: true, label: "Term", locked: false, page: 1 },
    // Cleared is changed too.
    { changed: true, label: "Notes", locked: false, page: 2 },
    { changed: false, label: null, locked: false, page: 3 },
  ]);
  assert.deepEqual(describePrefillEvidence(recorded), [
    'Filled in by the sender, and could not be changed: "Company name" (page 1)',
    "Filled in by the sender, and left as it was: a text field on page 3",
    'Filled in by the sender, and changed by the signer: "Term" (page 1), "Notes" (page 2)',
  ]);
});

test("a signature from before this was recorded says nothing about it", () => {
  assert.deepEqual(describePrefillEvidence(undefined), []);
  assert.deepEqual(describePrefillEvidence([]), []);
  assert.deepEqual(describePrefillEvidence("odd"), []);
});
