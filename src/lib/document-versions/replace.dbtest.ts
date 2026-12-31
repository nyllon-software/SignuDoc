import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import {
  afterStatement,
  openTestDatabase,
  waitUntilBlockedBy,
} from "../db/test-database.ts";
import {
  copyEnvelopeToDraft,
  createDraftEnvelope,
  deleteDraftEnvelope,
  EnvelopeMutationError,
  FIELDS_CHANGED_MESSAGE,
  getDraftEnvelopeDocumentForUser,
  getEnvelopeDetailDataForUser,
  getEnvelopeThumbnailForUser,
  getPrepareEnvelopeDataForUser,
  getReviewEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  saveEnvelopeThumbnailForUser,
  sendDraftEnvelope,
} from "../envelopes.ts";
import { deleteEnvelopesAndFiles } from "../retention.ts";
import { verifyAuditChain } from "../services/audit.ts";
import { DocumentImportError } from "../services/document-import.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { saveEnvelopeAsTemplate } from "../templates.ts";
import { replaceDraftDocument } from "./replace.ts";
import {
  listEarlierVersions,
  readBrowserCopyName,
  readEarlierVersion,
} from "./versions.ts";

// Replacing the PDF of a draft, against a real Postgres and real files. Run
// with `npm run test:db`.

const SETTINGS = {
  APP_URL: "http://localhost:3000",
  DATABASE_URL:
    process.env.E2E_DATABASE_URL ??
    "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e",
  EMAIL_DRIVER: "capture",
  STORAGE_DRIVER: "local",
};
const settingsBefore = { ...process.env };

let database: pg.Pool;
let workDir: string;
let storageDir: string;
let storageService: StorageService;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-versions-"));
  storageDir = path.join(workDir, "storage");
  Object.assign(process.env, SETTINGS, {
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    STORAGE_LOCAL_DIR: storageDir,
  });
  storageService = createStorageService();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();

  for (const name of [
    ...Object.keys(SETTINGS),
    "EMAIL_CAPTURE_DIR",
    "STORAGE_LOCAL_DIR",
  ]) {
    if (settingsBefore[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = settingsBefore[name];
    }
  }

  await rm(workDir, { force: true, recursive: true });
});

const actor = {
  email: "sam@example.test",
  ipAddress: "203.0.113.8",
  userAgent: "Test browser",
};

async function createUser(): Promise<string> {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );

  return userId;
}

/** A PDF of that many pages, unlike any other. */
async function makePdf(pages: number, width = 612): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();

  pdf.setTitle(randomUUID());

  for (let page = 0; page < pages; page += 1) {
    pdf.addPage([width, 792]);
  }

  return pdf.save();
}

const sha256 = (body: Uint8Array) =>
  createHash("sha256").update(body).digest("hex");

/** A draft of three pages with a signature on the first and the last. */
async function createDraft() {
  const userId = await createUser();
  const body = await makePdf(3);
  const {
    envelope: { id: envelopeId },
  } = await createDraftEnvelope(
    userId,
    { sourcePdf: { body, filename: "nda-acme.pdf" }, title: "NDA" },
    { database, storageService },
  );
  const { signers } = await replaceDraftEnvelopeSigners(
    userId,
    envelopeId,
    {
      signers: [
        { email: `riley.${envelopeId}@example.test`, name: "Riley Recipient" },
      ],
    },
    database,
  );
  const { fields, fieldsRevision } = await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: [1, 3].map((page) => ({
        height: 0.05,
        page,
        signerId: signers[0]!.id!,
        type: "signature",
        width: 0.3,
        x: 0.1,
        y: 0.8,
      })),
    },
    database,
  );

  return { body, envelopeId, fields, fieldsRevision, userId };
}

type Draft = Awaited<ReturnType<typeof createDraft>>;

function replace(
  draft: Draft,
  body: Uint8Array,
  {
    filename = "nda-v2.pdf",
    pool = database,
    replaces = sha256(draft.body),
    userId = draft.userId,
  } = {},
) {
  return replaceDraftDocument(
    userId,
    draft.envelopeId,
    {
      replaces,
      sourcePdf: { body, contentType: "application/pdf", filename },
    },
    actor,
    { database: pool, storageService },
  );
}

const send = (
  draft: Draft,
  pool: pg.Pool = database,
  expectedDocument?: string,
) =>
  sendDraftEnvelope(
    draft.userId,
    draft.envelopeId,
    { senderEmail: actor.email, senderName: "Sam Sender" },
    { database: pool, expectedDocument },
  );

/** What is stored for an envelope, by file name. */
async function filesOf({ envelopeId, userId }: Draft): Promise<string[]> {
  const names = await readdir(
    path.join(storageDir, "users", userId, "envelopes", envelopeId),
  ).catch(() => []);

  // Beside each file, local storage keeps what it knows about it.
  return names.filter((name) => /\.(jpg|pdf)$/.test(name)).sort();
}

/** The smallest thing that says it is a JPEG, of 50 high and that width. */
const picture = (width = 40) =>
  Uint8Array.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0x32,
    0x00,
    width,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9,
  ]);

function refused(statusCode: number, message: RegExp) {
  return (error: unknown) =>
    error instanceof EnvelopeMutationError &&
    error.statusCode === statusCode &&
    message.test(error.message);
}

test("the new file takes the old one's place, which is kept, and it is all on record", async () => {
  const draft = await createDraft();
  const body = await makePdf(2, 500);
  const replaced = await replace(draft, body);

  assert.deepEqual(
    { ...replaced, browserCopyName: undefined },
    {
      browserCopyName: undefined,
      cutGroups: 0,
      filename: "nda-v2.pdf",
      pageCount: 2,
      removedFields: 1,
      version: 2,
    },
  );

  const now = await getPrepareEnvelopeDataForUser(
    draft.userId,
    draft.envelopeId,
    { database },
  );

  // The field on a page there still is stays where it was.
  assert.deepEqual(
    now?.fields.map(({ id, page, x, y }) => ({ id, page, x, y })),
    [{ id: draft.fields[0]!.id, page: 1, x: 0.1, y: 0.8 }],
  );
  assert.deepEqual(
    now?.pages.map(({ pageNumber, widthPt }) => ({ pageNumber, widthPt })),
    [
      { pageNumber: 1, widthPt: 500 },
      { pageNumber: 2, widthPt: 500 },
    ],
  );
  assert.equal(now?.signers.length, 1);

  const current = await getDraftEnvelopeDocumentForUser(
    draft.userId,
    draft.envelopeId,
    { database, storageService },
  );

  assert.equal(sha256(current.body), sha256(body));
  assert.equal(current.fileName, "nda-v2.pdf");

  const earlier = await readEarlierVersion(draft.envelopeId, 1, database);

  assert.equal(earlier?.filename, "nda-acme.pdf");
  assert.equal(
    sha256((await storageService.getObject(earlier!.pdfKey)).body),
    sha256(draft.body),
  );
  assert.equal(await readEarlierVersion(draft.envelopeId, 2, database), null);

  // An editor open on the earlier file cannot save onto this one.
  await assert.rejects(
    replaceDraftEnvelopeFields(
      draft.userId,
      draft.envelopeId,
      { expectedRevision: draft.fieldsRevision, fields: [] },
      database,
    ),
    refused(409, new RegExp(FIELDS_CHANGED_MESSAGE.slice(0, 30))),
  );

  // Once more, now from the second to a third.
  const third = await makePdf(2);
  const again = await replace(draft, third, {
    filename: "nda-v3.pdf",
    replaces: sha256(body),
  });

  assert.equal(again.version, 3);
  assert.notEqual(again.browserCopyName, replaced.browserCopyName);
  assert.equal(
    await readBrowserCopyName(draft.envelopeId, database),
    again.browserCopyName,
  );
  assert.deepEqual(
    (await listEarlierVersions(draft.envelopeId, database)).map(
      ({ filename, pageCount, version }) => [version, filename, pageCount],
    ),
    [
      [1, "nda-acme.pdf", 3],
      [2, "nda-v2.pdf", 2],
    ],
  );

  await send(draft);

  const { rows } = await database.query<{
    event: string;
    ip_address: string | null;
    metadata: Record<string, unknown> | null;
  }>(
    `select event, ip_address, metadata from audit_events where envelope_id = $1 order by sequence`,
    [draft.envelopeId],
  );

  assert.deepEqual(
    rows
      .filter(({ event }) => event === "document_replaced")
      .map(({ ip_address, metadata }) => ({ ip_address, ...metadata })),
    [
      {
        filename: "nda-v2.pdf",
        ip_address: actor.ipAddress,
        pageCount: 2,
        previousFilename: "nda-acme.pdf",
        previousPageCount: 3,
        previousSha256: sha256(draft.body),
        removedFields: 1,
        sha256: sha256(body),
        version: 2,
      },
      {
        filename: "nda-v3.pdf",
        ip_address: actor.ipAddress,
        pageCount: 2,
        previousFilename: "nda-v2.pdf",
        previousPageCount: 2,
        previousSha256: sha256(body),
        removedFields: 0,
        sha256: sha256(third),
        version: 3,
      },
    ],
  );
  assert.equal(
    rows.find(({ event }) => event === "sent")?.metadata?.documentSha256,
    sha256(third),
  );
  assert.equal((await verifyAuditChain(draft.envelopeId, database)).ok, true);

  const detail = await getEnvelopeDetailDataForUser(
    draft.userId,
    draft.envelopeId,
    database,
  );

  assert.ok(
    detail?.timeline.some(
      ({ description }) =>
        description ===
        "Document replaced: nda-acme.pdf (3 pages) by nda-v2.pdf (2 pages)",
    ),
  );
});

test("it is refused for anyone else, after sending, and for a file that will not do", async () => {
  const draft = await createDraft();
  const body = await makePdf(1);
  const stored = await filesOf(draft);

  await assert.rejects(
    replace(draft, body, { userId: await createUser() }),
    refused(404, /not found/),
  );
  await assert.rejects(replace(draft, draft.body), refused(400, /already has/));
  await assert.rejects(
    replace(draft, body, { replaces: "0".repeat(64) }),
    refused(409, /replaced in the meantime/),
  );
  await assert.rejects(
    replace(draft, new TextEncoder().encode("not a PDF")),
    DocumentImportError,
  );

  for (const status of ["sent", "completed", "declined", "voided"]) {
    await database.query(`update envelopes set status = $1 where id = $2`, [
      status,
      draft.envelopeId,
    ]);
    await assert.rejects(
      replace(draft, body),
      refused(409, /Only the document of a draft/),
    );
  }

  // Nothing was left behind, and nothing recorded.
  assert.deepEqual(await filesOf(draft), stored);
  assert.deepEqual(await listEarlierVersions(draft.envelopeId, database), []);
  assert.equal(
    (
      await database.query(
        `select 1 from audit_events where envelope_id = $1 and event = 'document_replaced'`,
        [draft.envelopeId],
      )
    ).rowCount,
    0,
  );
});

test("of two replacements at once, one is made and the other is told", async () => {
  const draft = await createDraft();
  const results = await Promise.allSettled([
    replace(draft, await makePdf(1)),
    replace(draft, await makePdf(2)),
  ]);
  const refusals = results.filter((result) => result.status === "rejected");

  assert.equal(refusals.length, 1);
  assert.ok(refused(409, /in the meantime/)(refusals[0]!.reason));
  assert.equal(
    (await listEarlierVersions(draft.envelopeId, database)).length,
    1,
  );
  assert.equal((await filesOf(draft)).length, 2);
});

test("a document replaced while its draft is being sent is not sent unseen", async () => {
  const draft = await createDraft();
  const body = await makePdf(3);
  let replaced = false;
  // Right after the send has read what it checks.
  const pool = afterStatement(
    database,
    (text) => !replaced && text.includes("FROM signers"),
    async () => {
      replaced = true;
      await replace(draft, body);
    },
  );

  await assert.rejects(
    send(draft, pool),
    refused(409, /changed while it was being sent/),
  );
  assert.ok(replaced);
  await send(draft);
});

test("a review page still open on the earlier document cannot send the new one", async () => {
  const draft = await createDraft();
  const reviewed = async () =>
    (await getReviewEnvelopeDataForUser(
      draft.userId,
      draft.envelopeId,
      database,
    ))!.documentSha256;
  const before = await reviewed();

  assert.equal(before, sha256(draft.body));
  await replace(draft, await makePdf(3));
  await assert.rejects(
    send(draft, database, before),
    refused(409, /replaced in the meantime/),
  );
  await send(draft, database, await reviewed());
});

test("a file stays when its draft has it after all and only the answer was lost", async () => {
  const draft = await createDraft();
  const body = await makePdf(2);
  let changing = false;
  const pool = afterStatement(
    database,
    (text) => {
      changing ||= text.includes("INSERT INTO envelope_document_versions");

      return changing && text === "COMMIT";
    },
    () => {
      changing = false;

      return Promise.reject(new Error("Connection terminated unexpectedly"));
    },
  );

  await assert.rejects(
    replace(draft, body, { pool }),
    /Connection terminated unexpectedly/,
  );

  const now = await getDraftEnvelopeDocumentForUser(
    draft.userId,
    draft.envelopeId,
    { database, storageService },
  );

  assert.equal(sha256(now.body), sha256(body));
  await send(draft);
});

test("a template or a copy is never made of two documents", async () => {
  const draft = await createDraft();
  let replaced = false;
  const pool = afterStatement(
    database,
    (text) => !replaced && text.includes("FROM envelope_pages"),
    async () => {
      replaced = true;
      await replace(draft, await makePdf(1));
    },
  );

  await assert.rejects(
    saveEnvelopeAsTemplate(
      draft.userId,
      draft.envelopeId,
      { name: "Mixed" },
      { database: pool, storageService },
    ),
    /replaced in the meantime/,
  );
  assert.ok(replaced);

  // A copy is made of a sent one, whose first invitation can still fail.
  const sent = await createDraft();
  const setStatus = (status: string) =>
    database.query(`update envelopes set status = $1 where id = $2`, [
      status,
      sent.envelopeId,
    ]);
  let read = false;

  await setStatus("sent");
  await assert.rejects(
    copyEnvelopeToDraft(sent.userId, sent.envelopeId, {
      database,
      storageService: {
        ...storageService,
        getObject: async (key) => {
          const file = await storageService.getObject(key);

          if (!read) {
            read = true;
            await setStatus("draft");
            await replace(sent, await makePdf(3));
            await setStatus("sent");
          }

          return file;
        },
      },
    }),
    refused(409, /replaced in the meantime/),
  );
  assert.ok(read);
});

test("the sender hears of a group of choices that lost some of them", async () => {
  const draft = await createDraft();
  const radio = (page: number, groupId: string, y: number) => ({
    groupId,
    height: 0.03,
    label: `${groupId} ${String(page)}`,
    page,
    required: true,
    signerId: draft.fields[0]!.signerId,
    type: "radio" as const,
    width: 0.03,
    x: 0.1,
    y,
  });

  await replaceDraftEnvelopeFields(
    draft.userId,
    draft.envelopeId,
    {
      fields: [
        // One group loses a button, one goes whole, one stays whole.
        radio(1, "cut", 0.1),
        radio(1, "cut", 0.2),
        radio(3, "cut", 0.1),
        radio(3, "gone", 0.2),
        radio(3, "gone", 0.3),
        radio(1, "kept", 0.3),
        radio(1, "kept", 0.4),
      ],
    },
    database,
  );

  const { cutGroups, removedFields } = await replace(draft, await makePdf(2));

  assert.deepEqual(
    { cutGroups, removedFields },
    { cutGroups: 1, removedFields: 3 },
  );
});

test("a replacement that comes while the draft is being sent waits, and is refused", async () => {
  const draft = await createDraft();
  const stored = await filesOf(draft);
  const holder = await database.connect();

  try {
    await holder.query("begin");
    await holder.query(`update envelopes set status = 'sent' where id = $1`, [
      draft.envelopeId,
    ]);

    const waiting = replace(draft, await makePdf(1));

    waiting.catch(() => undefined);
    await waitUntilBlockedBy(database, holder);
    await holder.query("commit");
    await assert.rejects(waiting, refused(409, /Only the document of a draft/));
  } finally {
    holder.release();
  }

  assert.deepEqual(await filesOf(draft), stored);
});

test("each file has its own first-page picture, under its own name", async () => {
  const draft = await createDraft();
  const { envelopeId, userId } = draft;
  const read = (ifNoneMatch?: string) =>
    getEnvelopeThumbnailForUser(userId, envelopeId, {
      database,
      ifNoneMatch,
      storageService,
    });

  await saveEnvelopeThumbnailForUser(userId, envelopeId, picture(), {
    database,
    storageService,
  });

  const { etag } = await read();

  const { browserCopyName } = await replace(draft, await makePdf(1));

  // The browser's copy is of the earlier file, and there is no other yet.
  await assert.rejects(read(etag), /no thumbnail yet/);

  // One drawn from the earlier file, by a page that was still open on it.
  await assert.rejects(
    saveEnvelopeThumbnailForUser(userId, envelopeId, picture(41), {
      database,
      storageService,
    }),
    /replaced in the meantime/,
  );
  await saveEnvelopeThumbnailForUser(userId, envelopeId, picture(42), {
    database,
    document: browserCopyName,
    storageService,
  });

  const later = await read(etag);

  assert.ok(!later.isNotModified);
  assert.deepEqual(
    new Uint8Array(await new Response(later.picture.stream).arrayBuffer()),
    picture(42),
  );
  assert.notEqual(later.etag, etag);
  assert.equal((await read(later.etag)).isNotModified, true);
});

/** A draft with an earlier file, and a picture of each. */
async function createReplacedDraft() {
  const draft = await createDraft();
  const { envelopeId, userId } = draft;
  const save = (document?: string) =>
    saveEnvelopeThumbnailForUser(userId, envelopeId, picture(), {
      database,
      document,
      storageService,
    });

  await save();
  await save((await replace(draft, await makePdf(1))).browserCopyName);
  assert.equal((await filesOf(draft)).length, 4);

  return draft;
}

test("every file goes with the envelope, whichever way that is deleted", async () => {
  const deleted = await createReplacedDraft();

  await deleteDraftEnvelope(deleted.userId, deleted.envelopeId, {
    database,
    storageService,
  });
  assert.deepEqual(await filesOf(deleted), []);

  // As the retention rules, a closed account and an erased signer do it.
  const swept = await createReplacedDraft();

  await deleteEnvelopesAndFiles([swept.envelopeId], database, storageService);
  assert.deepEqual(await filesOf(swept), []);
});

test("a draft given another document while it is being deleted is not deleted without that file", async () => {
  const draft = await createDraft();
  let replaced = false;
  const pool = afterStatement(
    database,
    (text) => !replaced && text.includes("envelope_document_versions"),
    async () => {
      replaced = true;
      await replace(draft, await makePdf(1));
    },
  );

  await assert.rejects(
    deleteDraftEnvelope(draft.userId, draft.envelopeId, {
      database: pool,
      storageService,
    }),
    refused(409, /can no longer be deleted/),
  );
  assert.ok(replaced);
  await deleteDraftEnvelope(draft.userId, draft.envelopeId, {
    database,
    storageService,
  });
  assert.deepEqual(await filesOf(draft), []);
});

test("an envelope handed to another account keeps its files together", async () => {
  const draft = await createDraft();
  const keeper = await createUser();

  await database.query(`update envelopes set user_id = $1 where id = $2`, [
    keeper,
    draft.envelopeId,
  ]);
  await replace(draft, await makePdf(1), { userId: keeper });
  assert.equal((await filesOf(draft)).length, 2);
});
