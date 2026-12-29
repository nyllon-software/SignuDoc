import assert from "node:assert/strict";
import { test } from "node:test";

import { HOSTED_BRANDING } from "./branding.ts";
import {
  buildFinishedCopyEmail,
  parseFinishedCopyAddresses,
  planFinishedNotices,
} from "./finished-copies.ts";

// The email footer links to pages on this site.
process.env.APP_URL ??= "https://sign.example.test";

test("addresses are split, tidied and listed once", () => {
  assert.deepEqual(
    parseFinishedCopyAddresses(" A@acme.com; b@acme.com,a@acme.com\nnope "),
    { addresses: ["a@acme.com", "b@acme.com"], invalid: ["nope"] },
  );
  assert.deepEqual(parseFinishedCopyAddresses(""), {
    addresses: [],
    invalid: [],
  });
});

test("the sender is left out only when another address is told", () => {
  const plan = (
    emailSenderWhenFinished: boolean,
    finishedCopyAddresses: string[],
  ) =>
    planFinishedNotices({
      alreadySentTo: ["Riley@example.test"],
      emailSenderWhenFinished,
      finishedCopyAddresses,
    });

  assert.deepEqual(plan(true, []), { copyAddresses: [], emailSender: true });
  assert.deepEqual(plan(false, []), { copyAddresses: [], emailSender: true });
  assert.deepEqual(plan(true, ["contracts@acme.com"]), {
    copyAddresses: ["contracts@acme.com"],
    emailSender: true,
  });
  assert.deepEqual(plan(false, ["contracts@acme.com"]), {
    copyAddresses: ["contracts@acme.com"],
    emailSender: false,
  });
  // Already gets the document as a signer.
  assert.deepEqual(plan(false, ["riley@example.test"]), {
    copyAddresses: [],
    emailSender: false,
  });
});

test("the copy says who sent it, who signed it and where the files are", () => {
  const input = {
    attached: true,
    branding: HOSTED_BRANDING,
    envelopeTitle: "Lease <1>",
    envelopeUrl: "https://sign.example.test/envelopes/1",
    senderEmail: "sam@acme.com",
    senderName: "Sam Sender",
    signers: [
      { email: "riley@example.test", name: "Riley" },
      { email: "casey@example.test", name: "Casey" },
    ],
    to: "contracts@acme.com",
  };
  const email = buildFinishedCopyEmail(input);

  assert.equal(email.to, "contracts@acme.com");
  assert.equal(email.subject, '"Lease <1>" is fully signed');
  assert.match(email.textBody, /sent by Sam Sender \(sam@acme\.com\)/);
  assert.match(email.textBody, /- Casey \(casey@example\.test\)/);
  assert.match(email.textBody, /are attached/);
  assert.match(email.htmlBody, /Lease &lt;1&gt;/);
  assert.match(
    buildFinishedCopyEmail({ ...input, attached: false }).textBody,
    /too large to attach/,
  );
});
