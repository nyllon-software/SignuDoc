import assert from "node:assert/strict";
import { test } from "node:test";

import { PDFDocument } from "pdf-lib";

import { apiCreateEnvelopeSchema } from "../api/envelopes.ts";
import { buildOpenApiDocument } from "../api/openapi.ts";
import { findUnreadablePrefill } from "./readable.ts";
import {
  applyPrefillByLabel,
  describePrefilledField,
  isLockedPrefill,
  MAX_FIELD_PREFILL_LENGTH,
  storedPrefill,
  tidyPrefillText,
} from "./prefill.ts";
import { fieldPlacementSchema, fieldRecordSchema } from "../schemas/field.ts";
import { signingPayloadSchema } from "../schemas/signing.ts";
import { useTemplateSchema } from "../schemas/template.ts";
import {
  StorageObjectNotFoundError,
  type StorageService,
} from "../services/storage.ts";
import { describeTemplatePrefillProblem } from "./template.ts";

// Prefilled text on text fields: what is accepted, what a field's row keeps,
// how the API fills a template in by label, and when a text is too long to
// send. The parts that need a database are in prefill.dbtest.ts.

const placement = {
  height: 0.05,
  page: 1,
  signerId: "signer-1",
  width: 0.3,
  x: 0.1,
  y: 0.1,
};

function firstIssue(candidate: unknown) {
  const parsed = fieldPlacementSchema.safeParse(candidate);

  assert.equal(parsed.success, false, "the field was accepted");

  const issue = parsed.error?.issues[0];

  return { message: issue?.message, path: issue?.path.join(".") };
}

test("a text field takes prefilled text, with or without a lock", () => {
  const plain = fieldPlacementSchema.parse({ ...placement, type: "text" });

  assert.equal(plain.prefill, undefined);
  assert.equal(plain.locked, undefined);

  const prefilled = fieldPlacementSchema.parse({
    ...placement,
    prefill: "  Acme Holdings Ltd ",
    type: "text",
  });

  // Kept without the spaces around it, like a label.
  assert.equal(prefilled.prefill, "Acme Holdings Ltd");
  assert.equal(prefilled.locked, undefined);

  const locked = fieldPlacementSchema.parse({
    ...placement,
    locked: true,
    prefill: "Acme Holdings Ltd",
    required: false,
    type: "text",
  });

  assert.equal(locked.prefill, "Acme Holdings Ltd");
  assert.equal(locked.locked, true);

  // The longest text a signer may type is the longest that may be prefilled.
  assert.equal(
    fieldPlacementSchema.safeParse({
      ...placement,
      prefill: "a".repeat(MAX_FIELD_PREFILL_LENGTH),
      type: "text",
    }).success,
    true,
  );
});

test("an empty prefill is no prefill, and `locked: false` says nothing", () => {
  for (const prefill of ["", "   "]) {
    const parsed = fieldPlacementSchema.parse({
      ...placement,
      prefill,
      type: "text",
    });

    assert.equal(parsed.prefill, undefined);
  }

  // An app that always sends both keys is not refused for it.
  assert.equal(
    fieldPlacementSchema.safeParse({
      ...placement,
      locked: false,
      type: "signature",
    }).success,
    true,
  );
  assert.equal(
    fieldPlacementSchema.safeParse({
      ...placement,
      locked: false,
      type: "text",
    }).success,
    true,
  );
});

test("prefilled text is refused on other fields, when too long, and when not one line", () => {
  for (const type of [
    "signature",
    "initials",
    "date",
    "name",
    "checkbox",
    "number",
  ] as const) {
    assert.deepEqual(
      firstIssue({ ...placement, prefill: "42", type }),
      {
        message: "Only text fields can have prefilled text",
        path: "prefill",
      },
      type,
    );
  }

  assert.deepEqual(
    firstIssue({
      ...placement,
      options: ["Yes", "No"],
      prefill: "Yes",
      type: "dropdown",
    }),
    { message: "Only text fields can have prefilled text", path: "prefill" },
  );
  assert.deepEqual(
    firstIssue({
      ...placement,
      prefill: "a".repeat(MAX_FIELD_PREFILL_LENGTH + 1),
      type: "text",
    }),
    {
      message: "Prefilled text can be at most 5000 characters",
      path: "prefill",
    },
  );

  for (const prefill of [
    "1 Main Street\nSpringfield",
    "Acme\tLtd",
    "a\u0000b",
  ]) {
    assert.deepEqual(
      firstIssue({ ...placement, prefill, type: "text" }),
      {
        message: "Prefilled text must be one line, without line breaks",
        path: "prefill",
      },
      JSON.stringify(prefill),
    );
  }

  assert.deepEqual(
    firstIssue({ ...placement, prefill: "broken \ud83d", type: "text" }),
    {
      message: "Prefilled text must contain valid Unicode text",
      path: "prefill",
    },
  );
  assert.equal(
    fieldPlacementSchema.safeParse({ ...placement, prefill: 42, type: "text" })
      .success,
    false,
  );
});

test("only a text field with prefilled text can be locked", () => {
  const refused = {
    message: "Only a text field with prefilled text can be locked",
    path: "locked",
  };

  assert.deepEqual(
    firstIssue({ ...placement, locked: true, type: "text" }),
    refused,
  );
  assert.deepEqual(
    firstIssue({ ...placement, locked: true, prefill: "  ", type: "text" }),
    refused,
  );
  assert.deepEqual(
    firstIssue({ ...placement, locked: true, type: "signature" }),
    refused,
  );
  assert.deepEqual(
    firstIssue({ ...placement, locked: true, type: "checkbox" }),
    refused,
  );
  assert.equal(
    fieldPlacementSchema.safeParse({
      ...placement,
      locked: "yes",
      prefill: "Acme",
      type: "text",
    }).success,
    false,
  );
});

test("a stored field and the signing page carry the prefill, and only the signer's own fields do", () => {
  const record = fieldRecordSchema.parse({
    ...placement,
    createdAt: 1,
    locked: true,
    prefill: "Acme Holdings Ltd",
    type: "text",
    updatedAt: 1,
  });

  assert.equal(record.prefill, "Acme Holdings Ltd");
  assert.equal(record.locked, true);
  // The sender's text is not an answer until the signer signs.
  assert.equal(record.value, undefined);

  const field = {
    height: 0.05,
    id: "field-1",
    label: "Company name",
    page: 1,
    required: true,
    signerId: "signer-1",
    signerName: "Riley Recipient",
    type: "text",
    width: 0.3,
    x: 0.1,
    y: 0.1,
  };
  const page = signingPayloadSchema.parse({
    consentUrl: "/consent",
    consentedAt: null,
    currentSignerFields: [
      { ...field, locked: true, prefill: "Acme Holdings Ltd" },
    ],
    declineUrl: "/decline",
    disclosure: { sections: [], statement: "I agree.", version: "1" },
    documentUrl: "/document",
    envelopeId: "envelope-1",
    envelopeTitle: "NDA",
    fieldFitUrl: "/fit",
    pageCount: 1,
    pages: [],
    senderName: "Sam Sender",
    signer: {
      email: "riley@example.test",
      id: "signer-1",
      name: "Riley Recipient",
      order: 1,
    },
    state: "ready",
    submitUrl: "/submit",
    // What another signer has already signed with. It has no prefill of its
    // own to show: a key that is sent anyway is dropped.
    visibleFields: [
      {
        ...field,
        id: "field-2",
        locked: true,
        prefill: "Not for this signer",
        signerId: "signer-2",
        signerName: "Casey Second",
        submittedAt: 5,
        value: "Signed text",
      },
    ],
  });

  assert.equal(page.currentSignerFields[0]?.prefill, "Acme Holdings Ltd");
  assert.equal(page.currentSignerFields[0]?.locked, true);
  assert.equal("prefill" in page.visibleFields[0]!, false);
  assert.equal("locked" in page.visibleFields[0]!, false);
  assert.equal(page.visibleFields[0]?.value, "Signed text");
});

test("a field's row keeps a prefill only for a text field, and a lock only with a prefill", () => {
  assert.deepEqual(
    storedPrefill({ locked: true, prefill: "Acme", type: "text" }),
    { locked: true, prefill: "Acme" },
  );
  assert.deepEqual(storedPrefill({ prefill: "Acme", type: "text" }), {
    locked: false,
    prefill: "Acme",
  });
  assert.deepEqual(storedPrefill({ locked: true, type: "text" }), {
    locked: false,
    prefill: null,
  });
  assert.deepEqual(
    storedPrefill({ locked: true, prefill: "Acme", type: "number" }),
    { locked: false, prefill: null },
  );
  assert.equal(
    isLockedPrefill({ locked: true, prefill: "Acme", type: "text" }),
    true,
  );
  assert.equal(isLockedPrefill({ prefill: "Acme", type: "text" }), false);
  assert.equal(isLockedPrefill({ locked: true, type: "text" }), false);
});

test("the editor keeps typed prefill text as one tidy line", () => {
  assert.equal(tidyPrefillText("  Acme Holdings Ltd  "), "Acme Holdings Ltd");
  assert.equal(tidyPrefillText("   "), undefined);
  assert.equal(tidyPrefillText(""), undefined);
  // A pasted address comes with its line breaks.
  assert.equal(
    tidyPrefillText("1 Main Street\r\nSpringfield\t12345"),
    "1 Main Street Springfield 12345",
  );
  assert.equal(tidyPrefillText("broken \ud83d"), "broken �");

  // What it keeps is what the field accepts.
  assert.equal(
    fieldPlacementSchema.safeParse({
      ...placement,
      prefill: tidyPrefillText("1 Main Street\r\nSpringfield \ud83d"),
      type: "text",
    }).success,
    true,
  );
});

test("the API fills a template in by label: every text field with the label, and unknown labels are named", () => {
  const fields = [
    { label: "Company name", prefill: "Acme Ltd", type: "text", y: 1 },
    { label: "Company name", type: "text", y: 2 },
    { label: "Term", locked: true, prefill: "2 years", type: "text", y: 3 },
    { label: "Notes", type: "text", y: 4 },
    { type: "text", y: 5 },
    // Not a text field, whatever it is called.
    { label: "Company name", type: "checkbox", y: 6 },
    { label: "Signature", type: "signature", y: 7 },
  ];
  const filled = applyPrefillByLabel(fields, {
    "Company name": "Borealis GmbH",
    Term: "3 years",
  });

  assert.deepEqual(filled.unknownLabels, []);
  assert.deepEqual(filled.fields, [
    { label: "Company name", prefill: "Borealis GmbH", type: "text", y: 1 },
    { label: "Company name", prefill: "Borealis GmbH", type: "text", y: 2 },
    // The lock stays as the template has it.
    { label: "Term", locked: true, prefill: "3 years", type: "text", y: 3 },
    { label: "Notes", type: "text", y: 4 },
    { type: "text", y: 5 },
    { label: "Company name", type: "checkbox", y: 6 },
    { label: "Signature", type: "signature", y: 7 },
  ]);
  // The template's own list is left as it was.
  assert.equal(fields[0]?.prefill, "Acme Ltd");

  // Exact match: capitals and spaces count, and only text fields have a
  // label to fill in by.
  assert.deepEqual(
    applyPrefillByLabel(fields, {
      "company name": "x",
      "Company name ": "x",
      Signature: "x",
      Term: "3 years",
    }).unknownLabels,
    ["company name", "Company name ", "Signature"],
  );
  assert.deepEqual(applyPrefillByLabel(fields, {}), {
    fields,
    unknownLabels: [],
  });
});

test("using a template takes prefilled text by label, checked like a field's own", () => {
  const people = {
    signers: [{ email: "riley@example.test", name: "Riley Recipient" }],
    title: "NDA",
  };

  assert.equal(useTemplateSchema.parse(people).prefill, undefined);
  assert.deepEqual(
    useTemplateSchema.parse({
      ...people,
      prefill: { "Company name": "  Acme Holdings Ltd " },
    }).prefill,
    { "Company name": "Acme Holdings Ltd" },
  );

  const refuse = (prefill: unknown) => {
    const parsed = useTemplateSchema.safeParse({ ...people, prefill });

    assert.equal(parsed.success, false, JSON.stringify(prefill));

    const issue = parsed.error?.issues[0];

    return `${issue?.path.join(".") ?? ""}: ${issue?.message ?? ""}`;
  };

  // The path names the label, so the caller knows which text is wrong.
  assert.equal(
    refuse({ Term: "  " }),
    "prefill.Term: Prefilled text cannot be empty",
  );
  assert.equal(
    refuse({ Term: "a".repeat(MAX_FIELD_PREFILL_LENGTH + 1) }),
    "prefill.Term: Prefilled text can be at most 5000 characters",
  );
  assert.equal(
    refuse({ Address: "1 Main Street\nSpringfield" }),
    "prefill.Address: Prefilled text must be one line, without line breaks",
  );
  assert.equal(
    refuse({ Term: "broken \ud83d" }),
    "prefill.Term: Prefilled text must contain valid Unicode text",
  );
  assert.match(refuse({ Term: 3 }), /^prefill\.Term: /);
  assert.match(refuse(["3 years"]), /^prefill: /);
});

test("the API takes prefill and locked on a field and describes them", () => {
  const body = {
    fields: [
      {
        height: 0.05,
        label: "Company name",
        locked: true,
        page: 1,
        prefill: "Acme Holdings Ltd",
        signer: "client",
        type: "text",
        width: 0.3,
        x: 0.1,
        y: 0.5,
      },
    ],
    signers: [
      { email: "casey@example.test", name: "Casey Client", ref: "client" },
    ],
    title: "NDA",
  };
  const parsed = apiCreateEnvelopeSchema.parse(body);

  assert.equal(parsed.fields[0]?.prefill, "Acme Holdings Ltd");
  assert.equal(parsed.fields[0]?.locked, true);
  assert.equal(
    apiCreateEnvelopeSchema.safeParse({
      ...body,
      fields: [{ ...body.fields[0], locked: "yes" }],
    }).success,
    false,
  );

  const document = buildOpenApiDocument("https://sign.example.com/api/v1");
  const { Field, Template } = document.components.schemas;
  const fromTemplate =
    document.paths["/templates/{id}/envelopes"].post.requestBody.content[
      "application/json"
    ].schema.properties;

  assert.equal(Field.properties.prefill.maxLength, MAX_FIELD_PREFILL_LENGTH);
  assert.equal(Field.properties.locked.type, "boolean");
  assert.equal(
    fromTemplate.prefill.additionalProperties.maxLength,
    MAX_FIELD_PREFILL_LENGTH,
  );
  assert.deepEqual(Template.required, [
    "object",
    "id",
    "name",
    "roles",
    "textFields",
  ]);
  assert.deepEqual(Template.properties.textFields.items.required, [
    "label",
    "prefill",
    "locked",
    "required",
    "role",
  ]);
});

const letterPage = [{ heightPt: 792, pageNumber: 1, widthPt: 612 }];
const signers = [{ id: "signer-1", name: "Riley Recipient" }];
const LONG_TEXT = `BEGIN ${"W".repeat(240)} FINISH-MARKER`;

// The box a long answer is refused in at signing (long-text-field.dbtest.ts).
const smallBox = { height: 0.06, page: 1, width: 0.19, x: 0.69, y: 0.32 };

test("a prefilled text too long to read in its box is found, and named by its label", async () => {
  const signature = {
    ...smallBox,
    signerId: "signer-1",
    type: "signature" as const,
  };
  const text = { ...smallBox, signerId: "signer-1", type: "text" as const };

  // Nothing prefilled, nothing to measure.
  assert.equal(
    await findUnreadablePrefill(signers, [signature, text], letterPage),
    null,
  );
  assert.equal(
    await findUnreadablePrefill(
      signers,
      [signature, { ...text, prefill: "Acme Holdings Ltd" }],
      letterPage,
    ),
    null,
  );

  const unlabelled = await findUnreadablePrefill(
    signers,
    [signature, { ...text, prefill: LONG_TEXT }],
    letterPage,
  );

  assert.match(
    unlabelled ?? "",
    /^The prefilled text of a text field for Riley Recipient on page 1 is too long to fit in its box at a readable size\. Make the box bigger, or shorten the text to \d+ characters or fewer\.$/,
  );

  // The first one that does not fit is the one named.
  const labelled = await findUnreadablePrefill(
    signers,
    [
      { ...text, label: "Company name", prefill: "Acme Holdings Ltd" },
      { ...text, label: "Registered address", prefill: LONG_TEXT },
      { ...text, label: "Notes", prefill: LONG_TEXT },
    ],
    letterPage,
  );

  assert.match(
    labelled ?? "",
    /^The prefilled text of the field "Registered address" for Riley Recipient on page 1 is too long/,
  );

  // The same text in a box big enough for it is fine.
  assert.equal(
    await findUnreadablePrefill(
      signers,
      [{ ...text, height: 0.2, prefill: LONG_TEXT, width: 0.8, x: 0.1 }],
      letterPage,
    ),
    null,
  );
  assert.equal(
    describePrefilledField({ label: "Term" }),
    'The prefilled text of the field "Term"',
  );
});

function makeMemoryStorage(files: Record<string, Uint8Array>): {
  reads: string[];
  storage: StorageService;
} {
  const reads: string[] = [];
  const refuse = async (): Promise<never> => {
    throw new Error("unexpected storage call");
  };

  return {
    reads,
    storage: {
      deleteObject: refuse,
      async getObject(key) {
        reads.push(key);

        const body = files[key];

        if (!body) {
          throw new StorageObjectNotFoundError(key);
        }

        return {
          body,
          bucketName: "test-bucket",
          contentLength: body.byteLength,
          contentType: "application/pdf",
          key,
        };
      },
      getObjectStream: refuse,
      headObject: refuse,
      putObject: refuse,
    },
  };
}

test("a template with a prefilled text too long for its box is refused before it is sent to many", async () => {
  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);

  const key = "templates/letter.pdf";
  const { reads, storage } = makeMemoryStorage({ [key]: await pdf.save() });
  const role = { id: "role-1", name: "Client" };
  const signature = {
    height: 0.03,
    page: 1,
    required: true,
    signerId: role.id,
    type: "signature",
    width: 0.2,
    x: 0.1,
    y: 0.1,
  };
  const text = {
    ...signature,
    ...smallBox,
    label: "Company name",
    type: "text",
  };
  const sourcePdf = { filename: "letter.pdf", key };

  // A template with nothing prefilled never touches storage.
  assert.equal(
    await describeTemplatePrefillProblem(
      [role],
      [signature, text],
      sourcePdf,
      storage,
    ),
    null,
  );
  assert.deepEqual(reads, []);

  assert.equal(
    await describeTemplatePrefillProblem(
      [role],
      [signature, { ...text, prefill: "Acme Holdings Ltd" }],
      sourcePdf,
      storage,
    ),
    null,
  );
  assert.match(
    (await describeTemplatePrefillProblem(
      [role],
      [signature, { ...text, locked: true, prefill: LONG_TEXT }],
      sourcePdf,
      storage,
    )) ?? "",
    /^The prefilled text of the field "Company name" for Client on page 1 is too long to fit in its box at a readable size/,
  );
});
