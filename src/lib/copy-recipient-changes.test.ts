import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describeCopyRecipientChangedEvent,
  describeRecordedCopyRecipients,
  labelAuditEvent,
} from "./services/audit.ts";

test("a copy_recipient_changed event is described in plain words", () => {
  const person = { recipient: "cam@example.test", recipientName: "Cam Copy" };

  assert.equal(
    describeCopyRecipientChangedEvent({ change: "added", ...person }),
    "Copy recipient added: Cam Copy <cam@example.test>",
  );
  assert.equal(
    describeCopyRecipientChangedEvent({ change: "removed", ...person }),
    "Copy recipient removed: Cam Copy <cam@example.test>",
  );
  assert.equal(
    describeCopyRecipientChangedEvent({
      change: "corrected",
      previousEmail: "cma@example.test",
      previousName: "Cam Copy",
      ...person,
    }),
    "Copy recipient corrected from Cam Copy <cma@example.test> to Cam Copy <cam@example.test>",
  );
  assert.equal(
    labelAuditEvent("copy_recipient_changed"),
    "Copy recipient changed",
  );
  assert.equal(labelAuditEvent("signer_corrected"), "Signer corrected");
  assert.equal(labelAuditEvent("sent"), "sent");
});

test("without the addresses it still says what changed", () => {
  assert.equal(
    describeCopyRecipientChangedEvent({
      change: "corrected",
      previousName: "Cam Copy",
      recipientName: "Cam Copy",
    }),
    "Copy recipient's email address corrected: Cam Copy",
  );
  assert.equal(
    describeCopyRecipientChangedEvent({
      change: "corrected",
      previousName: "Cma Copy",
      recipientName: "Cam Copy",
    }),
    "Copy recipient corrected from Cma Copy to Cam Copy",
  );
});

test("a sent event says who was to get a copy, if anyone was", () => {
  assert.equal(
    describeRecordedCopyRecipients({
      copyRecipients: [
        { email: "cam@example.test", name: "Cam Copy", signerId: "a" },
        { name: "Dana Dropped", signerId: "b" },
      ],
    }),
    "to get a copy once everyone has signed: Cam Copy <cam@example.test>, Dana Dropped",
  );
  assert.equal(describeRecordedCopyRecipients({}), null);
  assert.equal(describeRecordedCopyRecipients(null), null);
});
