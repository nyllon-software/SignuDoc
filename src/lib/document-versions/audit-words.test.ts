import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describeDocumentReplacedEvent,
  describeDocumentReplacedEvidence,
} from "../services/audit.ts";

const metadata = {
  filename: "nda-v2.pdf",
  pageCount: 1,
  previousFilename: "nda-acme.pdf",
  previousPageCount: 3,
  previousSha256: "a".repeat(64),
  removedFields: 2,
  sha256: "b".repeat(64),
  version: 2,
};

test("a replaced document is described by both files", () => {
  assert.equal(
    describeDocumentReplacedEvent(metadata),
    "Document replaced: nda-acme.pdf (3 pages) by nda-v2.pdf (1 page)",
  );
  assert.deepEqual(describeDocumentReplacedEvidence(metadata), [
    `version 1 (nda-acme.pdf, 3 pages, SHA-256 ${"a".repeat(64)}) replaced by version 2 (nda-v2.pdf, 1 page, SHA-256 ${"b".repeat(64)})`,
    "2 fields removed with the pages",
  ]);
  assert.deepEqual(
    describeDocumentReplacedEvidence({ ...metadata, removedFields: 0 }).length,
    1,
  );
});

test("without the names, as on the signers' certificate, it still says which files", () => {
  const { filename, previousFilename, ...redacted } = metadata;

  assert.ok(filename && previousFilename);
  assert.equal(describeDocumentReplacedEvent(redacted), "Document replaced");
  assert.deepEqual(describeDocumentReplacedEvidence(redacted), [
    `version 1 (3 pages, SHA-256 ${"a".repeat(64)}) replaced by version 2 (1 page, SHA-256 ${"b".repeat(64)})`,
    "2 fields removed with the pages",
  ]);
  assert.deepEqual(describeDocumentReplacedEvidence({}), []);
});

test("a document replaced while it was out says why, and what no longer counts", () => {
  const sent = { ...metadata, reason: "Wrong term", whileSent: true };

  assert.equal(
    describeDocumentReplacedEvent(sent),
    "Document replaced: nda-acme.pdf (3 pages) by nda-v2.pdf (1 page) — Wrong term",
  );
  assert.deepEqual(describeDocumentReplacedEvidence(sent).slice(-2), [
    "reason: Wrong term",
    "replaced while out for signature, before anyone had signed; earlier signing links and agreements to sign electronically no longer counted",
  ]);
});
