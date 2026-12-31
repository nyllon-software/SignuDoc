import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";
import { ZodError } from "zod";

import { createApiKey } from "../api-keys.ts";
import {
  apiCreateEnvelopeSchema,
  createEnvelopeForApi,
  sendEnvelopeForApi,
  type ApiActor,
} from "../api/envelopes.ts";
import { bulkSendFromTemplate, BulkSendError } from "../bulk-send.ts";
import { openTestDatabase } from "../db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import {
  copyEnvelopeToDraft,
  createDraftEnvelope,
  EnvelopeMutationError,
  getPrepareEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
} from "../envelopes.ts";
import { exportSignerData } from "../signer-data.ts";
import { issueSigningLink } from "../services/signing-links.ts";
import { getRecipientCertificateKey } from "../services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import {
  checkSigningFieldFit,
  getSigningPayloadForToken,
  recordSignerConsent,
  SigningMutationError,
  submitSigningForToken,
} from "../signing.ts";
import {
  createTemplateFromUpload,
  getTemplateEditorDataForUser,
  replaceTemplateFields,
  replaceTemplateRoles,
} from "../template-editing.ts";
import {
  createDraftFromTemplate,
  getTemplateForBulkSend,
  listTemplatesForUser,
  saveEnvelopeAsTemplate,
  TemplateError,
} from "../templates.ts";

// Prefilled text against a real Postgres and real files: it is kept wherever
// fields are stored or copied, a caller of the API can set it by label, a
// text too long to read is refused before sending, and a locked field is
// signed with the sender's text whatever the signing page sends. Run with
// `npm run test:db`.

const SETTINGS = [
  "APP_URL",
  "DATABASE_URL",
  "EMAIL_CAPTURE_DIR",
  "EMAIL_DRIVER",
  "STORAGE_DRIVER",
  "STORAGE_LOCAL_DIR",
] as const;

const DAY = 24 * 60 * 60;
const LONG_TEXT = `BEGIN ${"W".repeat(240)} FINISH-MARKER`;
// Where a long answer does not fit (long-text-field.dbtest.ts).
const SMALL_BOX = { height: 0.06, width: 0.19, x: 0.69, y: 0.32 };

let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
let sourcePdf: Uint8Array;
const createdUsers: string[] = [];
const settingsBefore = new Map<string, string | undefined>();

before(async () => {
  database = await openTestDatabase();
  // Sending reads the install's name through the shared pool.
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-prefill-"));

  for (const name of SETTINGS) {
    settingsBefore.set(name, process.env[name]);
  }

  process.env.APP_URL = "http://localhost:3000";
  process.env.DATABASE_URL =
    process.env.E2E_DATABASE_URL ??
    "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e";
  process.env.EMAIL_CAPTURE_DIR = path.join(workDir, "outbox");
  process.env.EMAIL_DRIVER = "capture";
  process.env.STORAGE_DRIVER = "local";
  process.env.STORAGE_LOCAL_DIR = path.join(workDir, "storage");
  storageService = createStorageService();

  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);
  pdf.addPage([612, 792]);
  sourcePdf = await pdf.save();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();

  for (const [name, value] of settingsBefore) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  await rm(workDir, { force: true, recursive: true });
});

async function createUser(role: "admin" | "user" = "user"): Promise<string> {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `
      insert into public."user" (id, name, email, role, "emailVerified")
      values ($1, 'Sam Sender', $2, $3, true)
    `,
    [userId, `${userId}@example.test`, role],
  );

  return userId;
}

function field(
  signerId: string,
  type: string,
  y: number,
  extra: Record<string, unknown> = {},
) {
  return {
    height: 0.03,
    page: 1,
    required: true,
    signerId,
    type,
    width: 0.3,
    x: 0.1,
    y,
    ...extra,
  };
}

const options = () => ({ database, storageService });

/**
 * A two-page draft for a client and for us. The client has a locked company
 * name (twice, once on each page), a term they may change and an empty
 * text field with no label; we have an empty field called Notes.
 */
async function createPreparedDraft(userId: string) {
  const draft = await createDraftEnvelope(
    userId,
    {
      sourcePdf: { body: sourcePdf, filename: "nda.pdf" },
      title: "NDA",
    },
    options(),
  );
  const envelopeId = draft.envelope.id;
  const saved = await replaceDraftEnvelopeSigners(
    userId,
    envelopeId,
    {
      signers: [
        { email: "riley@example.test", name: "Riley Recipient" },
        { email: "casey@example.test", name: "Casey Second" },
      ],
    },
    database,
  );
  const [riley, casey] = saved.signers.map((signer) => signer.id) as [
    string,
    string,
  ];
  const result = await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: [
        field(riley, "signature", 0.1),
        field(casey, "signature", 0.15, { page: 2 }),
        field(riley, "text", 0.2, {
          label: "Company name",
          locked: true,
          prefill: "Acme Holdings Ltd",
        }),
        field(riley, "text", 0.25, {
          label: "Company name",
          locked: true,
          page: 2,
          prefill: "Acme Holdings Ltd",
        }),
        field(riley, "text", 0.3, { label: "Term", prefill: "2 years" }),
        field(riley, "text", 0.35, { required: false }),
        field(casey, "text", 0.4, { label: "Notes", required: false }),
      ],
    },
    database,
  );

  return { casey, envelopeId, result, riley };
}

type PrefillSummary = {
  label: string | null;
  locked: boolean;
  page: number;
  prefill: string | null;
  signer: string;
};

/** The text fields of an envelope as their rows have them, in a fixed order. */
async function textFieldRows(envelopeId: string): Promise<PrefillSummary[]> {
  const result = await database.query<PrefillSummary & { value: null }>(
    `
      select f.label, f.locked, f.page, f.prefill, s.name as signer, f.value
      from fields f
      join signers s on s.id = f.signer_id
      where f.envelope_id = $1 and f.type = 'text'
      order by f.page, f.y
    `,
    [envelopeId],
  );

  for (const row of result.rows) {
    // The sender's text is never an answer in a draft.
    assert.equal(row.value, null);
  }

  return result.rows.map(({ label, locked, page, prefill, signer }) => ({
    label,
    locked,
    page,
    prefill,
    signer,
  }));
}

async function countEnvelopes(userId: string): Promise<number> {
  const result = await database.query<{ total: number }>(
    `select count(*)::int as total from envelopes where user_id = $1`,
    [userId],
  );

  return result.rows[0]!.total;
}

async function envelopeStatus(envelopeId: string) {
  const result = await database.query<{ status: string }>(
    `select status from envelopes where id = $1`,
    [envelopeId],
  );

  return result.rows[0]?.status ?? null;
}

const PREPARED_TEXT_FIELDS = (first: string, second: string) => [
  {
    label: "Company name",
    locked: true,
    page: 1,
    prefill: "Acme Holdings Ltd",
    signer: first,
  },
  { label: "Term", locked: false, page: 1, prefill: "2 years", signer: first },
  { label: null, locked: false, page: 1, prefill: null, signer: first },
  { label: "Notes", locked: false, page: 1, prefill: null, signer: second },
  {
    label: "Company name",
    locked: true,
    page: 2,
    prefill: "Acme Holdings Ltd",
    signer: first,
  },
];

test("a draft keeps prefilled text and its lock, and gives them back to the editor", async () => {
  const userId = await createUser();
  const { casey, envelopeId, result, riley } =
    await createPreparedDraft(userId);

  assert.deepEqual(
    await textFieldRows(envelopeId),
    PREPARED_TEXT_FIELDS("Riley Recipient", "Casey Second"),
  );

  // What the save answers with, and what the editor loads, say the same.
  const prepared = await getPrepareEnvelopeDataForUser(userId, envelopeId, {
    database,
  });

  for (const fields of [result.fields, prepared!.fields]) {
    assert.deepEqual(
      fields
        .filter((placed) => placed.type === "text")
        .map((placed) => [placed.label, placed.prefill, placed.locked]),
      [
        ["Company name", "Acme Holdings Ltd", true],
        ["Term", "2 years", undefined],
        [undefined, undefined, undefined],
        ["Notes", undefined, undefined],
        ["Company name", "Acme Holdings Ltd", true],
      ],
    );
  }

  // The editor saves the whole list again. A field whose text was taken
  // out is no longer locked, and a lock can be taken off on its own.
  await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: [
        field(riley, "signature", 0.1),
        field(casey, "signature", 0.15, { page: 2 }),
        field(riley, "text", 0.2, { label: "Company name", locked: false }),
        field(riley, "text", 0.3, {
          label: "Term",
          locked: false,
          prefill: "  5 years ",
        }),
      ],
    },
    database,
  );
  assert.deepEqual(await textFieldRows(envelopeId), [
    {
      label: "Company name",
      locked: false,
      page: 1,
      prefill: null,
      signer: "Riley Recipient",
    },
    {
      label: "Term",
      locked: false,
      page: 1,
      prefill: "5 years",
      signer: "Riley Recipient",
    },
  ]);

  // What is not allowed is refused, and the saved list stays.
  for (const wrong of [
    field(riley, "number", 0.5, { prefill: "42" }),
    field(riley, "text", 0.5, { locked: true }),
    field(riley, "text", 0.5, { prefill: "two\nlines" }),
  ]) {
    await assert.rejects(
      replaceDraftEnvelopeFields(
        userId,
        envelopeId,
        { fields: [field(riley, "signature", 0.1), wrong] },
        database,
      ),
      ZodError,
    );
  }

  assert.equal((await textFieldRows(envelopeId)).length, 2);
});

test("the database refuses a prefill on another kind of field, an empty one, and a lock without one", async () => {
  const userId = await createUser();
  const { envelopeId, riley } = await createPreparedDraft(userId);
  const insert = (type: string, prefill: string | null, locked: boolean) =>
    database.query(
      `
        insert into fields (
          id, envelope_id, signer_id, type, page, x, y, width, height,
          prefill, locked
        ) values ($1, $2, $3, $4, 1, 0.1, 0.6, 0.2, 0.05, $5, $6)
      `,
      [randomUUID(), envelopeId, riley, type, prefill, locked],
    );

  await assert.rejects(
    insert("number", "42", false),
    /fields_prefill_only_on_text/,
  );
  await assert.rejects(
    insert("checkbox", "x", false),
    /fields_prefill_only_on_text/,
  );
  await assert.rejects(
    insert("text", "   ", false),
    /fields_prefill_only_on_text/,
  );
  await assert.rejects(
    insert("text", "a".repeat(5001), false),
    /fields_prefill_only_on_text/,
  );
  await assert.rejects(
    insert("text", null, true),
    /fields_locked_needs_prefill/,
  );
  await insert("text", "a".repeat(5000), true);
  await insert("text", null, false);
});

test("a template and a copy keep the sender's prefilled text, and never what a signer entered", async () => {
  const userId = await createUser();
  const { envelopeId } = await createPreparedDraft(userId);

  // The envelope went out, and the client changed the term when signing.
  await database.query(
    `update envelopes set status = 'sent', sent_at = 1 where id = $1`,
    [envelopeId],
  );
  await database.query(
    `
      update fields
      set value = case label when 'Term' then '9 years' else prefill end,
          submitted_at = 2
      where envelope_id = $1 and type = 'text' and prefill is not null
    `,
    [envelopeId],
  );

  const copied = await copyEnvelopeToDraft(userId, envelopeId, options());

  assert.deepEqual(
    await textFieldRows(copied.id),
    PREPARED_TEXT_FIELDS("Riley Recipient", "Casey Second"),
  );

  const template = await saveEnvelopeAsTemplate(
    userId,
    envelopeId,
    { name: "Mutual NDA", roleNames: ["Client", "Us"] },
    options(),
  );
  const stored = await database.query<{ fields: string }>(
    `select fields::text as fields from templates where id = $1`,
    [template.id],
  );

  assert.ok(stored.rows[0]!.fields.includes("2 years"));
  assert.ok(stored.rows[0]!.fields.includes("Acme Holdings Ltd"));
  assert.ok(!stored.rows[0]!.fields.includes("9 years"));

  // What the API shows of it: the text fields with a label or a prefill.
  const listed = (await listTemplatesForUser(userId, database)).find(
    (item) => item.id === template.id,
  );

  assert.deepEqual(listed?.textFields, [
    {
      label: "Company name",
      locked: true,
      prefill: "Acme Holdings Ltd",
      required: true,
      role: "Client",
    },
    {
      label: "Term",
      locked: false,
      prefill: "2 years",
      required: true,
      role: "Client",
    },
    {
      label: "Notes",
      locked: false,
      prefill: null,
      required: false,
      role: "Us",
    },
    {
      label: "Company name",
      locked: true,
      prefill: "Acme Holdings Ltd",
      required: true,
      role: "Client",
    },
  ]);

  const made = await createDraftFromTemplate(
    userId,
    template.id,
    {
      signers: [
        { email: "tess@example.test", name: "Tess Tenant" },
        { email: "lou@example.test", name: "Lou Landlord" },
      ],
      title: "NDA with Tess",
    },
    options(),
  );

  assert.deepEqual(
    await textFieldRows(made.envelopeId),
    PREPARED_TEXT_FIELDS("Tess Tenant", "Lou Landlord"),
  );
});

test("the API sets a template's prefilled text by label for one envelope, and names a label it cannot find", async () => {
  const userId = await createUser();
  const { envelopeId } = await createPreparedDraft(userId);
  const template = await saveEnvelopeAsTemplate(
    userId,
    envelopeId,
    { name: "Mutual NDA", roleNames: ["Client", "Us"] },
    options(),
  );
  const people = {
    signers: [
      { email: "tess@example.test", name: "Tess Tenant" },
      { email: "lou@example.test", name: "Lou Landlord" },
    ],
    title: "NDA with Tess",
  };
  const made = await createDraftFromTemplate(
    userId,
    template.id,
    {
      ...people,
      prefill: {
        "Company name": "Borealis GmbH",
        Notes: " Reviewed by legal ",
      },
    },
    options(),
  );

  assert.deepEqual(await textFieldRows(made.envelopeId), [
    // Both fields with the label, and each keeps its lock.
    {
      label: "Company name",
      locked: true,
      page: 1,
      prefill: "Borealis GmbH",
      signer: "Tess Tenant",
    },
    {
      label: "Term",
      locked: false,
      page: 1,
      prefill: "2 years",
      signer: "Tess Tenant",
    },
    {
      label: null,
      locked: false,
      page: 1,
      prefill: null,
      signer: "Tess Tenant",
    },
    // Empty in the template, filled in for this envelope, not locked.
    {
      label: "Notes",
      locked: false,
      page: 1,
      prefill: "Reviewed by legal",
      signer: "Lou Landlord",
    },
    {
      label: "Company name",
      locked: true,
      page: 2,
      prefill: "Borealis GmbH",
      signer: "Tess Tenant",
    },
  ]);

  // The template itself still says what it said.
  const stored = await database.query<{ fields: string }>(
    `select fields::text as fields from templates where id = $1`,
    [template.id],
  );

  assert.ok(stored.rows[0]!.fields.includes("Acme Holdings Ltd"));
  assert.ok(!stored.rows[0]!.fields.includes("Borealis"));

  const before = await countEnvelopes(userId);
  const refused = (prefill: Record<string, string>) =>
    createDraftFromTemplate(
      userId,
      template.id,
      { ...people, prefill },
      options(),
    ).then(
      () => null,
      (error: unknown) => error,
    );
  const unknown = await refused({
    "Company name": "Borealis GmbH",
    "Compny name": "Borealis GmbH",
  });

  assert.ok(unknown instanceof TemplateError, String(unknown));
  assert.equal(unknown.statusCode, 400);
  assert.equal(
    unknown.message,
    'No text field in this template has the label "Compny name".',
  );

  const several = await refused({ Signature: "x", term: "3 years" });

  assert.ok(several instanceof TemplateError, String(several));
  assert.equal(several.statusCode, 400);
  assert.equal(
    several.message,
    'These labels are not on any text field in this template: "Signature", "term".',
  );

  const empty = await refused({ Term: "   " });

  assert.ok(empty instanceof ZodError, String(empty));
  assert.deepEqual(empty.issues[0]?.path, ["prefill", "Term"]);

  // A request that is refused makes nothing.
  assert.equal(await countEnvelopes(userId), before);
});

async function createActor(): Promise<ApiActor> {
  const userId = await createUser("admin");
  const email = `${userId}@example.test`;
  const { summary } = await createApiKey(
    { email, userId },
    { expiresInDays: null, name: "CRM", scope: "write" },
    database,
  );

  return {
    apiKeyId: summary.id,
    email,
    ipAddress: "203.0.113.7",
    name: "Sam Sender",
    userAgent: "crm/1.0",
    userId,
  };
}

function apiRequest(
  textField: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return apiCreateEnvelopeSchema.parse({
    fields: [
      {
        height: 0.05,
        page: 1,
        signer: "client",
        type: "signature",
        width: 0.3,
        x: 0.1,
        y: 0.8,
      },
      {
        height: 0.05,
        page: 1,
        signer: "client",
        type: "text",
        width: 0.3,
        x: 0.1,
        y: 0.5,
        ...textField,
      },
    ],
    signers: [
      { email: "client@example.test", name: "Casey Client", ref: "client" },
    ],
    title: "NDA",
    ...extra,
  });
}

const apiPdf = () => ({
  body: sourcePdf,
  contentType: "application/pdf",
  filename: "nda.pdf",
});

test("another app sends prefilled and locked fields through the API", async () => {
  const actor = await createActor();
  const envelope = await createEnvelopeForApi(
    actor,
    apiRequest(
      { label: "Company name", locked: true, prefill: " Acme Holdings Ltd " },
      { send: { permittedUseConfirmed: true } },
    ),
    apiPdf(),
    database,
  );

  assert.equal(envelope.status, "sent");
  assert.deepEqual(await textFieldRows(envelope.id), [
    {
      label: "Company name",
      locked: true,
      page: 1,
      prefill: "Acme Holdings Ltd",
      signer: "Casey Client",
    },
  ]);

  // What a field does not allow is refused under the field's place in the
  // list, and nothing is kept.
  const before = await countEnvelopes(actor.userId);

  for (const [textField, path] of [
    [{ locked: true }, ["fields", 1, "locked"]],
    [{ prefill: "42", type: "number" }, ["fields", 1, "prefill"]],
  ] as const) {
    const refused = await createEnvelopeForApi(
      actor,
      apiRequest(textField),
      apiPdf(),
      database,
    ).then(
      () => null,
      (error: unknown) => error,
    );

    assert.ok(refused instanceof ZodError, String(refused));
    assert.deepEqual(refused.issues[0]?.path, path);
  }

  assert.equal(await countEnvelopes(actor.userId), before);
});

test("an envelope whose prefilled text is too long to read is not sent, from the web app or the API", async () => {
  const userId = await createUser();
  const draft = await createDraftEnvelope(
    userId,
    { sourcePdf: { body: sourcePdf, filename: "nda.pdf" }, title: "NDA" },
    options(),
  );
  const envelopeId = draft.envelope.id;
  const saved = await replaceDraftEnvelopeSigners(
    userId,
    envelopeId,
    { signers: [{ email: "riley@example.test", name: "Riley Recipient" }] },
    database,
  );
  const riley = saved.signers[0]!.id;
  const fieldsWith = (text: Record<string, unknown>) => ({
    fields: [
      field(riley, "signature", 0.1),
      field(riley, "text", 0.2, { label: "Company name", prefill: "Acme" }),
      field(riley, "text", 0.32, {
        label: "Registered address",
        page: 2,
        prefill: LONG_TEXT,
        ...text,
      }),
    ],
  });
  const send = () =>
    sendDraftEnvelope(
      userId,
      envelopeId,
      { senderEmail: "sam@example.test", senderName: "Sam Sender" },
      { database },
    );
  const tooLong = (error: unknown) =>
    error instanceof EnvelopeMutationError &&
    error.statusCode === 400 &&
    /^The prefilled text of the field "Registered address" for Riley Recipient on page 2 is too long to fit in its box at a readable size\. Make the box bigger, or shorten the text to \d+ characters or fewer\.$/.test(
      error.message,
    );

  // A draft keeps it: the sender may still be making the box bigger.
  await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    fieldsWith({ ...SMALL_BOX, locked: true }),
    database,
  );
  await assert.rejects(send(), tooLong);
  assert.equal(await envelopeStatus(envelopeId), "draft");

  // Not locked, the signer could shorten it, but they did not write it.
  await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    fieldsWith(SMALL_BOX),
    database,
  );
  await assert.rejects(send(), tooLong);
  assert.equal(await envelopeStatus(envelopeId), "draft");

  // In a box big enough for it, it goes out.
  await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    fieldsWith({ height: 0.2, locked: true, width: 0.8, x: 0.1 }),
    database,
  );
  await send();
  assert.equal(await envelopeStatus(envelopeId), "sent");

  // The API: a create that sends is refused whole, and so is sending a
  // draft made earlier.
  const actor = await createActor();
  const before = await countEnvelopes(actor.userId);
  const long = {
    ...SMALL_BOX,
    label: "Registered address",
    locked: true,
    page: 2,
    prefill: LONG_TEXT,
  };

  await assert.rejects(
    createEnvelopeForApi(
      actor,
      apiRequest(long, { send: { permittedUseConfirmed: true } }),
      apiPdf(),
      database,
    ),
    (error: unknown) =>
      error instanceof EnvelopeMutationError &&
      error.statusCode === 400 &&
      /^The prefilled text of the field "Registered address" for Casey Client on page 2 is too long/.test(
        error.message,
      ),
  );
  assert.equal(await countEnvelopes(actor.userId), before);

  const kept = await createEnvelopeForApi(
    actor,
    apiRequest(long),
    apiPdf(),
    database,
  );

  assert.equal(kept.status, "draft");
  await assert.rejects(
    sendEnvelopeForApi(
      actor,
      kept.id,
      { permittedUseConfirmed: true },
      database,
    ),
    (error: unknown) =>
      error instanceof EnvelopeMutationError &&
      error.statusCode === 400 &&
      /Registered address/.test(error.message),
  );
  assert.equal(await envelopeStatus(kept.id), "draft");
});

test("a template whose prefilled text is too long is refused before any row of a batch is made", async () => {
  const userId = await createUser();
  const draft = await createDraftEnvelope(
    userId,
    { sourcePdf: { body: sourcePdf, filename: "nda.pdf" }, title: "NDA" },
    options(),
  );
  const saved = await replaceDraftEnvelopeSigners(
    userId,
    draft.envelope.id,
    { signers: [{ email: "riley@example.test", name: "Riley Recipient" }] },
    database,
  );
  const riley = saved.signers[0]!.id;

  await replaceDraftEnvelopeFields(
    userId,
    draft.envelope.id,
    {
      fields: [
        field(riley, "signature", 0.1),
        field(riley, "text", 0.32, {
          ...SMALL_BOX,
          label: "Registered address",
          locked: true,
          prefill: LONG_TEXT,
        }),
      ],
    },
    database,
  );

  const template = await saveEnvelopeAsTemplate(
    userId,
    draft.envelope.id,
    { name: "NDA", roleNames: ["Client"] },
    options(),
  );
  const before = await countEnvelopes(userId);
  const named =
    /^The prefilled text of the field "Registered address" for Client on page 1 is too long/;

  await assert.rejects(
    getTemplateForBulkSend(userId, template.id, database, { storageService }),
    (error: unknown) =>
      error instanceof TemplateError &&
      error.statusCode === 400 &&
      named.test(error.message),
  );
  await assert.rejects(
    bulkSendFromTemplate(
      userId,
      template.id,
      { csv: "name,email\nAnn,ann@example.test\n" },
      options(),
    ),
    (error: unknown) =>
      error instanceof BulkSendError &&
      error.statusCode === 400 &&
      named.test(error.message),
  );
  assert.equal(await countEnvelopes(userId), before);
});

type SentField = {
  height?: number;
  label?: string;
  locked?: boolean;
  prefill?: string;
  required?: boolean;
  type: "signature" | "text";
  width?: number;
  x?: number;
  y?: number;
};

/**
 * An envelope out for signature: Riley first, with a link and their consent
 * given, then Casey. Each has the fields given, placed down the page in
 * order, and a real document, so the last signature can finish it.
 */
async function createSentEnvelope(fields: {
  casey: readonly SentField[];
  riley: readonly SentField[];
}) {
  const userId = await createUser();
  const envelopeId = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const link = await issueSigningLink({ expiresInSeconds: DAY, issuedAt: now });
  const key = `test/${envelopeId}.pdf`;
  const page = await PDFDocument.create();

  page.addPage([612, 792]);

  const bytes = await page.save();

  await storageService.putObject({
    body: bytes,
    contentType: "application/pdf",
    key,
  });
  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at, expires_at
      ) values ($1, $2, 'NDA', 'sent', $3, 'nda.pdf', $4, 1, $5, $6, $7)
    `,
    [
      envelopeId,
      userId,
      key,
      bytes.length,
      createHash("sha256").update(bytes).digest("hex"),
      now,
      now + 30 * DAY,
    ],
  );
  await database.query(
    `
      insert into envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
      values ($1, $2, 1, 612, 792)
    `,
    [randomUUID(), envelopeId],
  );

  const rileyId = randomUUID();
  const caseyId = randomUUID();

  await database.query(
    `
      insert into signers (
        id, envelope_id, name, email, sign_order, signing_step, status,
        signing_token_hash, signing_token_expires_at, turn_started_at,
        last_notified_at
      ) values
        ($1, $3, 'Riley Recipient', $4, 1, 1, 'notified', $6, $7, $8, $8),
        ($2, $3, 'Casey Second', $5, 2, 2, 'pending', null, null, null, null)
    `,
    [
      rileyId,
      caseyId,
      envelopeId,
      `${rileyId}@example.test`,
      `${caseyId}@example.test`,
      link.tokenHash,
      link.exp,
      now,
    ],
  );

  const place = async (signerId: string, placed: readonly SentField[]) => {
    const ids: string[] = [];

    for (const [index, item] of placed.entries()) {
      const id = randomUUID();

      ids.push(id);
      await database.query(
        `
          insert into fields (
            id, envelope_id, signer_id, type, page, x, y, width, height,
            required, label, prefill, locked, created_at
          ) values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        `,
        [
          id,
          envelopeId,
          signerId,
          item.type,
          item.x ?? (signerId === rileyId ? 0.1 : 0.55),
          item.y ?? 0.1 + index * 0.08,
          item.width ?? 0.35,
          item.height ?? 0.05,
          item.required ?? true,
          item.label ?? null,
          item.prefill ?? null,
          item.locked ?? false,
          now + index,
        ],
      );
    }

    return ids;
  };
  const rileyFields = await place(rileyId, fields.riley);
  const caseyFields = await place(caseyId, fields.casey);

  await recordSignerConsent(
    link.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );

  return {
    caseyFields,
    caseyId,
    envelopeId,
    rileyFields,
    rileyId,
    rileyToken: link.token,
  };
}

/** A link for the signer whose turn has come, as their invitation has one. */
async function takeOverLink(signerId: string) {
  const now = Math.floor(Date.now() / 1000);
  const link = await issueSigningLink({ expiresInSeconds: DAY, issuedAt: now });
  const updated = await database.query(
    `
      update signers
      set signing_token_hash = $1, signing_token_expires_at = $2
      where id = $3 and status = 'notified'
    `,
    [link.tokenHash, link.exp, signerId],
  );

  assert.equal(updated.rowCount, 1, "it is not this signer's turn");
  await recordSignerConsent(
    link.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );

  return link.token;
}

async function storedValues(fieldIds: readonly string[]) {
  const result = await database.query<{
    id: string;
    prefill: string | null;
    submitted_at: number | null;
    value: string | null;
  }>(`select id, value, prefill, submitted_at from fields where id = any($1)`, [
    fieldIds,
  ]);
  const byId = new Map(result.rows.map((row) => [row.id, row]));

  return fieldIds.map((id) => {
    const row = byId.get(id)!;

    return {
      prefill: row.prefill,
      submitted: row.submitted_at !== null,
      value: row.value,
    };
  });
}

function typedSignature(fieldId: string, value: string) {
  return { fieldId, inputMethod: "typed", type: "signature", value } as const;
}

async function extractPdfText(pdfBytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const parts: string[] = [];

  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();

    parts.push(
      content.items.map((item: { str?: string }) => item.str ?? "").join(" "),
    );
  }

  await document.destroy();

  return parts.join("\n").replace(/\s+/g, " ");
}

test("a signer starts from the prefilled text and may change or clear it, a locked field is signed with the sender's text, and nobody else sees either before then", async () => {
  const envelope = await createSentEnvelope({
    casey: [
      { type: "signature" },
      {
        label: "Fee",
        locked: true,
        prefill: "Casey's own fee of 7 percent",
        type: "text",
      },
    ],
    riley: [
      { type: "signature" },
      { label: "Term", prefill: "2 years", type: "text" },
      {
        label: "Company name",
        locked: true,
        prefill: "Acme Holdings Ltd",
        type: "text",
      },
      {
        label: "Note",
        prefill: "Nothing to add",
        required: false,
        type: "text",
      },
      {
        label: "Clause",
        locked: true,
        prefill: "Clause 4 applies",
        required: false,
        type: "text",
      },
    ],
  });
  const [signature, term, company, note, clause] = envelope.rileyFields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const [caseySignature, fee] = envelope.caseyFields as [string, string];

  // Riley's page: their own fields with the sender's text, and nothing of
  // Casey's, whose turn has not come.
  const rileyPage = await getSigningPayloadForToken(envelope.rileyToken, {
    database,
  });

  assert.deepEqual(
    rileyPage.currentSignerFields.map((shown) => [
      shown.label,
      shown.prefill,
      shown.locked,
    ]),
    [
      [undefined, undefined, undefined],
      ["Term", "2 years", undefined],
      ["Company name", "Acme Holdings Ltd", true],
      ["Note", "Nothing to add", undefined],
      ["Clause", "Clause 4 applies", true],
    ],
  );
  assert.deepEqual(rileyPage.visibleFields, []);
  assert.ok(!JSON.stringify(rileyPage).includes("7 percent"));

  const sign = (fields: unknown[]) =>
    submitSigningForToken(
      envelope.rileyToken,
      { clientTimezoneOffsetMinutes: 0, fields },
      { database },
    );

  // A required field that is cleared is still missing, prefilled or not.
  await assert.rejects(
    sign([typedSignature(signature, "Riley Recipient")]),
    (error: unknown) =>
      error instanceof SigningMutationError &&
      error.statusCode === 400 &&
      error.message === "Complete all required fields before finishing.",
  );
  assert.deepEqual(await storedValues([term, company, note, clause]), [
    { prefill: "2 years", submitted: false, value: null },
    { prefill: "Acme Holdings Ltd", submitted: false, value: null },
    { prefill: "Nothing to add", submitted: false, value: null },
    { prefill: "Clause 4 applies", submitted: false, value: null },
  ]);

  // Riley changes the term, clears the optional note, and their browser
  // sends other text for both locked fields.
  await sign([
    typedSignature(signature, "Riley Recipient"),
    { fieldId: term, type: "text", value: "3 years" },
    { fieldId: company, type: "text", value: "Evil Corp" },
    { fieldId: clause, type: "text", value: "No clause applies" },
  ]);
  assert.deepEqual(await storedValues([term, company, note, clause]), [
    // What the sender typed stays next to what the signer signed with.
    { prefill: "2 years", submitted: true, value: "3 years" },
    {
      prefill: "Acme Holdings Ltd",
      submitted: true,
      value: "Acme Holdings Ltd",
    },
    { prefill: "Nothing to add", submitted: false, value: null },
    { prefill: "Clause 4 applies", submitted: true, value: "Clause 4 applies" },
  ]);

  // Someone who asks for their data gets what was filled in for them too.
  const { fields: aboutCasey } = await exportSignerData(
    `${envelope.caseyId}@example.test`,
    database,
  );

  assert.deepEqual(
    aboutCasey
      .filter((stored) => stored.type === "text")
      .map((stored) => [stored.label, stored.prefill, stored.value]),
    [["Fee", "Casey's own fee of 7 percent", null]],
  );

  // Casey's turn: what Riley signed with is on the page as Riley's, the
  // cleared note is not, and Casey's own locked field has its text.
  const caseyToken = await takeOverLink(envelope.caseyId);
  const caseyPage = await getSigningPayloadForToken(caseyToken, { database });

  assert.deepEqual(
    caseyPage.visibleFields
      .filter((shown) => shown.type === "text")
      .map((shown) => [shown.label, shown.value, shown.signerName]),
    [
      ["Term", "3 years", "Riley Recipient"],
      ["Company name", "Acme Holdings Ltd", "Riley Recipient"],
      ["Clause", "Clause 4 applies", "Riley Recipient"],
    ],
  );
  assert.ok(
    !JSON.stringify(caseyPage.visibleFields).includes("Nothing to add"),
  );
  assert.ok(!JSON.stringify(caseyPage.visibleFields).includes("2 years"));
  assert.deepEqual(
    caseyPage.currentSignerFields.map((shown) => [
      shown.label,
      shown.prefill,
      shown.locked,
    ]),
    [
      [undefined, undefined, undefined],
      ["Fee", "Casey's own fee of 7 percent", true],
    ],
  );

  // Casey sends nothing at all for the locked field. It is signed with the
  // sender's text all the same, and the envelope is finished.
  await submitSigningForToken(
    caseyToken,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [typedSignature(caseySignature, "Casey Second")],
    },
    { database },
  );
  assert.deepEqual(await storedValues([fee]), [
    {
      prefill: "Casey's own fee of 7 percent",
      submitted: true,
      value: "Casey's own fee of 7 percent",
    },
  ]);
  assert.equal(await envelopeStatus(envelope.envelopeId), "completed");

  // The signed document has the values the signers signed with, as text
  // like any they typed, and neither the cleared note nor the tampering.
  const finished = await database.query<{ signed_pdf_key: string }>(
    `select signed_pdf_key from envelopes where id = $1`,
    [envelope.envelopeId],
  );
  const text = await extractPdfText(
    (await storageService.getObject(finished.rows[0]!.signed_pdf_key)).body,
  );

  for (const stamped of [
    "3 years",
    "Acme Holdings Ltd",
    "Clause 4 applies",
    "Casey's own fee of 7 percent",
  ]) {
    assert.ok(text.includes(stamped), stamped);
  }

  for (const absent of ["Nothing to add", "Evil Corp", "No clause applies"]) {
    assert.ok(!text.includes(absent), absent);
  }

  // The audit trail and both certificates, the sender's and the one the
  // signers get, say what the sender had filled in and what became of it.
  const signed = await database.query<{ prefilled: unknown }>(
    `
      select metadata -> 'prefilled' as prefilled from audit_events
      where envelope_id = $1 and event = 'signed'
      order by sequence
    `,
    [envelope.envelopeId],
  );

  assert.deepEqual(
    signed.rows.map((row) => row.prefilled),
    [
      [
        { changed: true, label: "Term", locked: false, page: 1 },
        { changed: false, label: "Company name", locked: true, page: 1 },
        { changed: true, label: "Note", locked: false, page: 1 },
        { changed: false, label: "Clause", locked: true, page: 1 },
      ],
      [{ changed: false, label: "Fee", locked: true, page: 1 }],
    ],
  );

  const {
    rows: [certificates],
  } = await database.query<{ key: string }>(
    `select evidence_key as key from envelopes where id = $1`,
    [envelope.envelopeId],
  );

  for (const key of [
    certificates!.key,
    getRecipientCertificateKey(certificates!.key),
  ]) {
    const certificate = await extractPdfText(
      (await storageService.getObject(key)).body,
    );

    for (const line of [
      'Filled in by the sender, and could not be changed: "Company name" (page 1), "Clause" (page 1)',
      'Filled in by the sender, and changed by the signer: "Term" (page 1), "Note" (page 1)',
      'Filled in by the sender, and could not be changed: "Fee" (page 1)',
    ]) {
      assert.ok(certificate.includes(line), `${key}: ${line}`);
    }
  }
});

test("a locked text is the sender's to shorten: its signer is not stopped by it, and is by their own long answer", async () => {
  // Sending refuses a prefilled text too long to read, so these rows stand
  // for one that got past it, such as one stored before that check.
  const locked = await createSentEnvelope({
    casey: [{ type: "signature" }],
    riley: [
      { type: "signature" },
      { ...SMALL_BOX, locked: true, prefill: LONG_TEXT, type: "text" },
    ],
  });

  await submitSigningForToken(
    locked.rileyToken,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [typedSignature(locked.rileyFields[0]!, "Riley Recipient")],
    },
    { database },
  );
  assert.deepEqual(await storedValues([locked.rileyFields[1]!]), [
    { prefill: LONG_TEXT, submitted: true, value: LONG_TEXT },
  ]);

  // Not locked, the signer can shorten it, and is asked to.
  const open = await createSentEnvelope({
    casey: [{ type: "signature" }],
    riley: [
      { type: "signature" },
      { ...SMALL_BOX, prefill: LONG_TEXT, type: "text" },
    ],
  });
  const [signature, text] = open.rileyFields as [string, string];
  const sign = (value: string) =>
    submitSigningForToken(
      open.rileyToken,
      {
        clientTimezoneOffsetMinutes: 0,
        fields: [
          typedSignature(signature, "Riley Recipient"),
          { fieldId: text, type: "text", value },
        ],
      },
      { database },
    );

  assert.equal(
    (
      await checkSigningFieldFit(
        open.rileyToken,
        { fieldId: text, value: LONG_TEXT },
        { database },
      )
    ).fits,
    false,
  );
  await assert.rejects(
    sign(LONG_TEXT),
    (error: unknown) =>
      error instanceof SigningMutationError &&
      error.statusCode === 400 &&
      /is too long to fit in its box/.test(error.message),
  );
  await sign("Acme Holdings Ltd");
  assert.deepEqual(await storedValues([text]), [
    { prefill: LONG_TEXT, submitted: true, value: "Acme Holdings Ltd" },
  ]);
});

test("a template set up in the editor keeps prefilled text and its lock, through a change of roles and into a draft", async () => {
  const userId = await createUser();
  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);

  const template = await createTemplateFromUpload(
    userId,
    {
      name: "Set up from a PDF",
      sourcePdf: {
        body: await pdf.save(),
        contentType: "application/pdf",
        filename: "nda.pdf",
      },
    },
    { database, storageService },
  );
  const editor = () =>
    getTemplateEditorDataForUser(userId, template.id, {
      database,
      storageService,
    });
  const role = (await editor())!.roles[0]!;
  const placed = (type: string, y: number, extra: object = {}) => ({
    height: 0.05,
    page: 1,
    required: true,
    signerId: role.id,
    type,
    width: 0.3,
    x: 0.1,
    y,
    ...extra,
  });

  await replaceTemplateFields(
    userId,
    template.id,
    {
      fields: [
        placed("signature", 0.8),
        placed("text", 0.3, {
          label: "Company name",
          locked: true,
          prefill: "Acme Holdings Ltd",
        }),
        placed("text", 0.4, { label: "Term", prefill: "2 years" }),
      ],
    },
    database,
  );
  await replaceTemplateRoles(
    userId,
    template.id,
    { roles: [{ id: role.id, name: "Counterparty" }] },
    database,
  );

  const kept = [
    ["Company name", "Acme Holdings Ltd", true],
    ["Term", "2 years", undefined],
  ];

  assert.deepEqual(
    (await editor())!.fields
      .filter((field) => field.type === "text")
      .map((field) => [field.label, field.prefill, field.locked]),
    kept,
  );

  const made = await createDraftFromTemplate(
    userId,
    template.id,
    {
      prefill: { Term: "3 years" },
      signers: [{ email: "riley@example.test", name: "Riley Recipient" }],
      title: "From the editor",
    },
    { database, storageService },
  );
  const stored = await database.query<{
    label: string;
    locked: boolean;
    prefill: string;
  }>(
    `select label, prefill, locked from fields where envelope_id = $1 and type = 'text' order by y`,
    [made.envelopeId],
  );

  assert.deepEqual(stored.rows, [
    { label: "Company name", locked: true, prefill: "Acme Holdings Ltd" },
    { label: "Term", locked: false, prefill: "3 years" },
  ]);
});
