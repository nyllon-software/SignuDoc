import assert from "node:assert/strict";
import test from "node:test";

import { describeTemplateChange } from "./template-audit-events.ts";

const client = { id: "a", kind: "signer", name: "Client", step: 1 };
const manager = { id: "b", kind: "signer", name: "Manager", step: 2 };

test("a change of signers says who signs when, who approves, and what went with it", () => {
  const describe = (
    previousSigners: unknown[],
    signers: unknown[],
    fieldsRemoved = 0,
  ) =>
    describeTemplateChange({
      fieldsRemoved,
      previousSigners,
      signers,
      what: "signers",
    });

  assert.equal(
    describe(
      [client, manager],
      [
        { ...manager, step: 1 },
        { ...client, step: 2 },
      ],
    ),
    'signers: 1. "Manager", 2. "Client" (were 1. "Client", 2. "Manager")',
  );
  // Signing at the same time from now on.
  assert.equal(
    describe([client, manager], [client, { ...manager, step: 1 }]),
    'signers: 1. "Client", 1. "Manager" (were 1. "Client", 2. "Manager")',
  );
  assert.equal(
    describe([client, manager], [client, { ...manager, kind: "approver" }], 2),
    'signers: 1. "Client", 2. "Manager" (approves) (were 1. "Client", 2. "Manager") with 2 fields removed',
  );
  // Swapped and both renamed at once: each now has the other's fields.
  assert.equal(
    describe(
      [client, manager],
      [
        { ...manager, name: "Client", step: 1 },
        { ...client, name: "Manager", step: 2 },
      ],
    ),
    'signers: 1. "Client", 2. "Manager" (the same names, given to each other\'s fields)',
  );
});

test("a change of fields and a closed account are said in words, and other records are left alone", () => {
  assert.equal(describeTemplateChange({ what: "fields" }), "fields");
  assert.equal(
    describeTemplateChange({
      newOwnerEmail: "kit@example.test",
      reason: "account_closed",
    }),
    "to kit@example.test, as its owner's account was closed",
  );
  assert.equal(describeTemplateChange({ shared: true }), null);
  assert.equal(describeTemplateChange({}), null);
});
