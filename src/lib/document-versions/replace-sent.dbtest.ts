import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { getApiEnvelope } from "../api/envelope-view.ts";
import {
  afterStatement,
  openTestDatabase,
  waitUntilBlockedBy,
} from "../db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import {
  createDraftEnvelope,
  EnvelopeMutationError,
  getEnvelopeDetailDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
  voidSentEnvelope,
} from "../envelopes.ts";
import { sendManualEnvelopeNudge } from "../reminders.ts";
import { verifyAuditChain } from "../services/audit.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { issueSigningLink } from "../services/signing-links.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import {
  approveSigningForToken,
  declineSigningForToken,
  getSigningDocumentForToken,
  getSigningPayloadForToken,
  recordSignerConsent,
  submitSigningForToken,
} from "../signing.ts";
import { replaceDraftDocument } from "./replace.ts";
import { replaceSentDocument } from "./replace-sent.ts";
import { readSentDocument } from "./sent-document.ts";
import { listEarlierVersions } from "./versions.ts";

// Replacing the PDF of an envelope that is out for signature, against a real
// Postgres and real files. Run with `npm run test:db`.

const SETTINGS = {
  APP_URL: "http://localhost:3000",
  DATABASE_URL:
    process.env.E2E_DATABASE_URL ??
    "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e",
  EMAIL_DRIVER: "capture",
  STORAGE_DRIVER: "local",
};
const settingsBefore = { ...process.env };
const REASON = "Wrong company address on page 2";

let database: pg.Pool;
let workDir: string;
let storageDir: string;
let storageService: StorageService;
const createdUsers: string[] = [];
const createdEndpoints: string[] = [];

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-replace-sent-"));
  storageDir = path.join(workDir, "storage");
  Object.assign(process.env, SETTINGS, {
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    STORAGE_LOCAL_DIR: storageDir,
  });
  storageService = createStorageService();
});

after(async () => {
  await database.query(
    `delete from public.webhook_endpoints where id = any($1)`,
    [createdEndpoints],
  );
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
  name: "Sam Sender",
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

async function pdfText(body: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(body),
    verbosity: 0,
  }).promise;
  const parts: string[] = [];

  for (let number = 1; number <= document.numPages; number += 1) {
    const { items } = await (await document.getPage(number)).getTextContent();

    parts.push(items.map((item: { str?: string }) => item.str ?? "").join(" "));
  }

  await document.destroy();

  return parts.join(" ").replace(/\s+/g, " ");
}

/** Remembers what is sent, and refuses to send to the addresses given. */
function mailbox(...unreachable: string[]) {
  const sent: TransactionalEmailMessage[] = [];
  const service: EmailService = {
    async send(message) {
      if (unreachable.includes(message.to)) {
        throw new Error("Mailbox unavailable");
      }

      sent.push(message);

      return {
        accepted: [message.to],
        messageId: `message-${String(sent.length)}`,
        rejected: [],
      };
    },
    async sendBatch() {
      throw new Error("not used");
    },
  };
  const tokenFor = (address: string) =>
    /\/sign\/([\w-]+)/.exec(
      sent.findLast(({ to }) => to === address)?.textBody ?? "",
    )?.[1] ?? "";

  return { sent, service, tokenFor };
}

/**
 * Three pages out for signature: Riley signs page 1 and Casey page 3, at the
 * same time, and then Dana approves.
 */
async function sendNda() {
  const userId = await createUser();
  const run = randomUUID().slice(0, 8);
  const address = (name: string) => `${name}.${run}@example.test`;
  const body = await makePdf(3);
  const {
    envelope: { id: envelopeId },
  } = await createDraftEnvelope(
    userId,
    { sourcePdf: { body, filename: "nda.pdf" }, title: "Acme NDA" },
    { database, storageService },
  );
  const { signers } = await replaceDraftEnvelopeSigners(
    userId,
    envelopeId,
    {
      signers: [
        { email: address("riley"), name: "Riley Recipient", signingStep: 1 },
        { email: address("casey"), name: "Casey Second", signingStep: 1 },
        {
          email: address("dana"),
          name: "Dana Decider",
          role: "approver",
          signingStep: 2,
        },
      ],
    },
    database,
  );
  const signerIds = signers.map(({ id }) => id!);
  const { fields } = await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: [1, 3].map((page, index) => ({
        height: 0.05,
        page,
        signerId: signerIds[index],
        type: "signature",
        width: 0.3,
        x: 0.1,
        y: 0.8,
      })),
    },
    database,
  );

  await sendDraftEnvelope(
    userId,
    envelopeId,
    { senderEmail: actor.email, senderName: actor.name },
    { database },
  );

  /** A link of that signer's that works now, as if from their email. */
  async function linkOf(place: number): Promise<string> {
    const link = await issueSigningLink({ expiresInSeconds: 3600 });

    await database.query(
      `
        update signers set signing_token_hash = $1, signing_token_expires_at = $2
        where id = $3
      `,
      [link.tokenHash, link.exp, signerIds[place]],
    );

    return link.token;
  }

  return { address, body, envelopeId, fields, linkOf, signerIds, userId };
}

type Sent = Awaited<ReturnType<typeof sendNda>>;

const agree = (token: string, through: pg.Pool = database) =>
  recordSignerConsent(
    token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database: through },
  );

function sign(
  sent: Sent,
  token: string,
  place: number,
  through: pg.Pool = database,
) {
  return submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [
        {
          fieldId: sent.fields[place]!.id,
          inputMethod: "typed",
          type: "signature",
          value: "A Signature",
        },
      ],
    },
    { database: through },
  );
}

function replace(
  sent: Sent,
  body: Uint8Array,
  {
    mail = mailbox().service,
    pool = database,
    replaces = sha256(sent.body),
    userId = sent.userId,
  } = {},
) {
  return replaceSentDocument(
    userId,
    sent.envelopeId,
    {
      reason: REASON,
      replaces,
      sourcePdf: {
        body,
        contentType: "application/pdf",
        filename: "nda-v2.pdf",
      },
    },
    actor,
    { database: pool, emailService: mail, storageService },
  );
}

type Trail = { event: string; metadata: Record<string, unknown> }[];

async function trailOf({ envelopeId }: Sent): Promise<Trail> {
  const { rows } = await database.query<Trail[number]>(
    `select event, metadata from audit_events where envelope_id = $1 order by sequence`,
    [envelopeId],
  );

  return rows;
}

/** Everything a refused replacement has to leave as it was. */
async function stateOf(sent: Sent) {
  const [envelope, signers, pages, trail, files] = await Promise.all([
    database.query(`select * from envelopes where id = $1`, [sent.envelopeId]),
    database.query(`select * from signers where envelope_id = $1 order by id`, [
      sent.envelopeId,
    ]),
    database.query(
      `select * from envelope_pages where envelope_id = $1 order by page_number`,
      [sent.envelopeId],
    ),
    trailOf(sent),
    readdir(
      path.join(storageDir, "users", sent.userId, "envelopes", sent.envelopeId),
    ),
  ]);

  return {
    envelope: envelope.rows,
    files: files.sort(),
    pages: pages.rows,
    signers: signers.rows,
    trail,
    versions: await listEarlierVersions(sent.envelopeId, database),
  };
}

function refused(statusCode: number, message: RegExp) {
  return (error: unknown) =>
    error instanceof EnvelopeMutationError &&
    error.statusCode === statusCode &&
    message.test(error.message);
}

const linkIsDead = (work: Promise<unknown>) =>
  assert.rejects(work, /no longer active|expired/);

test("the signers are told why, and from then on only the new document can be signed", async () => {
  const sent = await sendNda();
  const before = await stateOf(sent);
  const body = await makePdf(4);
  const mail = mailbox();
  const earlierLink = await sent.linkOf(0);

  // Riley had opened the earlier document, agreed, and asked for a code.
  await getSigningPayloadForToken(earlierLink, { database });
  await agree(earlierLink);
  await database.query(
    `
      update signers
      set email_code_hash = 'x', email_code_attempts = 2,
          email_code_expires_at = 4102444800, email_code_sent_at = 1700000000
      where id = $1
    `,
    [sent.signerIds[0]],
  );

  const viewedAt = async () =>
    (await getApiEnvelope(sent.userId, sent.envelopeId, database))!.signers.map(
      (signer) => signer.viewedAt !== null,
    );

  assert.deepEqual(await viewedAt(), [true, false, false]);

  const answer = await replace(sent, body, { mail: mail.service });

  assert.equal(answer.filename, "nda-v2.pdf");
  assert.equal(answer.pageCount, 4);
  assert.equal(answer.version, 2);
  assert.deepEqual(answer.told, ["Riley Recipient", "Casey Second"]);
  assert.deepEqual(answer.notTold, []);

  // Told: those whose turn it is, and not Dana, who was not asked yet.
  assert.deepEqual(
    mail.sent.map(({ to }) => to),
    [sent.address("riley"), sent.address("casey")],
  );

  for (const { htmlBody, subject, textBody } of mail.sent) {
    assert.match(subject, /New version of "Acme NDA"/);
    assert.match(textBody, /Sam Sender replaced the document/);
    assert.ok(textBody.includes(REASON) && htmlBody?.includes(REASON));
    assert.match(textBody, /This request expires on/);
  }

  // The rest of the envelope is as it was.
  const now = await stateOf(sent);
  const envelope = now.envelope[0] as Record<string, unknown>;

  assert.equal(envelope.source_pdf_hash, sha256(body));
  assert.equal(envelope.status, "sent");
  assert.equal(envelope.expires_at, before.envelope[0].expires_at);
  assert.equal(now.pages.length, 4);
  assert.deepEqual(
    (
      await database.query(
        `select id, page, x, y from fields where envelope_id = $1 order by page`,
        [sent.envelopeId],
      )
    ).rows,
    sent.fields.map(({ id, page, x, y }) => ({ id, page, x, y })),
  );

  // Nothing of what was done with the earlier document is left.
  await linkIsDead(getSigningPayloadForToken(earlierLink, { database }));
  await linkIsDead(getSigningDocumentForToken(earlierLink, { database }));
  await linkIsDead(agree(earlierLink));
  assert.deepEqual(await viewedAt(), [false, false, false]);

  const [riley, casey] = [
    mail.tokenFor(sent.address("riley")),
    mail.tokenFor(sent.address("casey")),
  ];
  const { rows: signers } = await database.query(
    `
      select consented_at, email_code_hash, email_code_attempts,
             email_code_expires_at, email_code_sent_at, signing_token_hash,
             signing_token_expires_at, status
      from signers where envelope_id = $1 order by sign_order
    `,
    [sent.envelopeId],
  );

  assert.deepEqual(
    signers,
    [riley, casey, null].map((token) => ({
      consented_at: null,
      email_code_attempts: 0,
      email_code_expires_at: null,
      email_code_hash: null,
      email_code_sent_at: null,
      signing_token_expires_at: token ? envelope.expires_at : null,
      signing_token_hash: token ? hashOpaqueToken(token) : null,
      status: token ? "notified" : "pending",
    })),
  );

  // On record, with whose links went; and each email.
  const replacement = (await trailOf(sent)).filter(({ event }) =>
    ["document_replaced", "email_sent"].includes(event),
  );

  assert.deepEqual(replacement.slice(-3), [
    {
      event: "document_replaced",
      metadata: {
        filename: "nda-v2.pdf",
        pageCount: 4,
        previousFilename: "nda.pdf",
        previousPageCount: 3,
        previousSha256: sha256(sent.body),
        reason: REASON,
        sha256: sha256(body),
        signerIds: sent.signerIds.slice(0, 2),
        version: 2,
        whileSent: true,
      },
    },
    ...["riley", "casey"].map((name, index) => ({
      event: "email_sent",
      metadata: {
        messageId: `message-${String(index + 1)}`,
        recipient: sent.address(name),
        signerId: sent.signerIds[index],
        template: "signing_invitation",
      },
    })),
  ]);

  // Everyone goes through the new one, from the start.
  const shown = await getSigningDocumentForToken(riley, { database });

  assert.equal(sha256(shown.body), sha256(body));
  await getSigningPayloadForToken(riley, { database });
  await getSigningPayloadForToken(riley, { database });
  assert.deepEqual(await viewedAt(), [true, false, false]);
  await assert.rejects(sign(sent, riley, 0), /agree|consent/i);
  await agree(riley);
  await sign(sent, riley, 0);
  await agree(casey);
  await sign(sent, casey, 1);

  const dana = await sent.linkOf(2);

  await agree(dana);
  await approveSigningForToken(
    dana,
    { clientTimezoneOffsetMinutes: 0, fields: [] },
    { database },
  );

  const finished = await stateOf(sent);
  const row = finished.envelope[0] as Record<string, string>;

  assert.equal(row.status, "completed");
  assert.equal(
    finished.trail.filter(({ event }) => event === "viewed").length,
    2,
  );
  assert.ok((await verifyAuditChain(sent.envelopeId, database)).ok);

  const signed = await storageService.getObject(row.signed_pdf_key!);

  assert.equal((await PDFDocument.load(signed.body)).getPageCount(), 4);

  const evidence = await pdfText(
    (await storageService.getObject(row.evidence_key!)).body,
  );

  assert.ok(evidence.includes(`Source document hash: ${sha256(body)}`));
  assert.ok(evidence.includes(`reason: ${REASON}`));
  assert.ok(evidence.includes(sha256(sent.body)));
});

test("a certificate never gives an agreement to the earlier document as one to the new", async () => {
  const sent = await sendNda();
  const earlierLink = await sent.linkOf(0);

  await agree(earlierLink);
  await replace(sent, await makePdf(3));
  await voidSentEnvelope(
    sent.userId,
    sent.envelopeId,
    { senderEmail: actor.email, senderName: actor.name },
    { database, storageService },
  );

  const { rows } = await database.query<{ key: string }>(
    `select evidence_key as key from envelopes where id = $1`,
    [sent.envelopeId],
  );
  const evidence = await pdfText(
    (await storageService.getObject(rows[0]!.key)).body,
  );

  assert.doesNotMatch(evidence, /Agreed to use electronic records/);
  assert.match(evidence, /agreements to sign electronically no longer counted/);
});

test("it is refused, and nothing changes, when the document can no longer be replaced", async () => {
  const sent = await sendNda();
  const mail = mailbox();
  const body = await makePdf(3);
  const other = await createUser();
  const set = (assignment: string) =>
    database.query(`update envelopes set ${assignment} where id = $1`, [
      sent.envelopeId,
    ]);
  const isRefused = async (
    expected: ReturnType<typeof refused>,
    options: Parameters<typeof replace>[2] & { body?: Uint8Array } = {},
  ) => {
    const before = await stateOf(sent);

    await assert.rejects(
      replace(sent, options.body ?? body, { mail: mail.service, ...options }),
      expected,
    );
    assert.deepEqual(await stateOf(sent), before);
    assert.equal(mail.sent.length, 0);
  };
  const isOffered = async () =>
    (await readSentDocument(sent.envelopeId, database)) !== null;

  assert.ok(await isOffered());
  await isRefused(refused(404, /not found/), { userId: other });
  await isRefused(refused(409, /in the meantime/), {
    replaces: "0".repeat(64),
  });
  await isRefused(refused(400, /already has/), { body: sent.body });
  await isRefused(refused(409, /Page 3 has a field.*only 2 pages/), {
    body: await makePdf(2),
  });
  await isRefused(refused(409, /Page 1 of the new PDF has another size/), {
    body: await makePdf(3, 595),
  });

  for (const [change, undo, message] of [
    ["part11 = true", "part11 = false", /Part 11/],
    [
      "signature_level = 'advanced', signature_provider = 'csc'",
      "signature_level = 'simple', signature_provider = null",
      /advanced or qualified/,
    ],
    ["delivery = 'embedded'", "delivery = 'email'", /signed in another app/],
    [
      "expires_at = 1700000000",
      "expires_at = 4102444800",
      /Set a new deadline/,
    ],
    ["status = 'voided'", "status = 'sent'", /no longer out for signature/],
    ["status = 'draft'", "status = 'sent'", /no longer out for signature/],
  ] as const) {
    await set(change);
    assert.equal(await isOffered(), false);
    await isRefused(refused(409, message));
    await set(undo);
  }

  assert.ok(await isOffered());

  const riley = await sent.linkOf(0);

  await agree(riley);
  await sign(sent, riley, 0);
  assert.equal(await isOffered(), false);
  await isRefused(refused(409, /already signed or approved/));
});

test("a page may be a point off, as programs round A4, and pages without fields may be anything", async () => {
  const sent = await sendNda();
  const pdf = await PDFDocument.load(await makePdf(3, 612.7));

  pdf.getPage(1).setSize(300, 300);

  const body = await pdf.save();

  assert.equal((await replace(sent, body)).pageCount, 3);
});

test("the change is stored before anyone hears of it", async () => {
  const sent = await sendNda();
  const body = await makePdf(3);
  const mail = mailbox();
  let looked = 0;

  await replace(sent, body, {
    mail: {
      ...mail.service,
      async send(message) {
        const token = /\/sign\/([\w-]+)/.exec(message.textBody)![1]!;
        const shown = await getSigningDocumentForToken(token, { database });

        assert.equal(sha256(shown.body), sha256(body));
        assert.ok(
          (await trailOf(sent)).some(
            ({ event }) => event === "document_replaced",
          ),
        );
        looked += 1;

        return mail.service.send(message);
      },
    },
  });
  assert.equal(looked, 2);

  // And when it cannot be stored, nobody hears anything.
  const before = await stateOf(sent);
  const failing = afterStatement(
    database,
    (text, values) =>
      text.includes("INSERT INTO audit_events") &&
      values.includes("document_replaced"),
    () => Promise.reject(new Error("The database went away.")),
  );

  await assert.rejects(
    replace(sent, await makePdf(3), {
      mail: mail.service,
      pool: failing,
      replaces: sha256(body),
    }),
    /went away/,
  );
  assert.deepEqual(await stateOf(sent), before);
  assert.equal(mail.sent.length, 2);
});

test("whoever the email did not reach is named, and gets the reason with a reminder", async () => {
  const sent = await sendNda();
  const riley = await sent.linkOf(0);

  // Reminded just before, which would refuse another reminder for a day.
  await database.query(
    `update signers set last_nudged_at = extract(epoch from now())::bigint where id = $1`,
    [sent.signerIds[0]],
  );

  const answer = await replace(sent, await makePdf(3), {
    mail: mailbox(sent.address("riley")).service,
  });

  assert.deepEqual(answer.told, ["Casey Second"]);
  assert.deepEqual(answer.notTold, ["Riley Recipient"]);
  await linkIsDead(getSigningPayloadForToken(riley, { database }));
  assert.deepEqual(
    (await trailOf(sent))
      .slice(-2)
      .map(({ event, metadata }) => [event, metadata.recipient]),
    [
      ["document_replaced", undefined],
      ["email_sent", sent.address("casey")],
    ],
  );

  const mail = mailbox();

  await sendManualEnvelopeNudge(
    sent.userId,
    sent.envelopeId,
    { senderEmail: actor.email, senderName: actor.name },
    { database, emailService: mail.service },
  );

  const reminder = mail.sent.find(({ to }) => to === sent.address("riley"))!;

  assert.match(reminder.textBody, /replaced with a new version/);
  assert.ok(reminder.textBody.includes(`Reason: ${REASON}`));
  assert.ok(reminder.htmlBody?.includes(`Reason: ${REASON}`));
  await getSigningPayloadForToken(mail.tokenFor(sent.address("riley")), {
    database,
  });
});

test("a reminder of a document that was not replaced since says nothing of it", async () => {
  const sent = await sendNda();
  const before = await makePdf(3);

  await replace(sent, before);

  // Dana's turn comes later: what was there before is nothing to Dana.
  await database.query(
    `update signers set status = 'signed' where id = any($1)`,
    [sent.signerIds.slice(0, 2)],
  );
  await database.query(`update signers set status = 'notified' where id = $1`, [
    sent.signerIds[2],
  ]);

  const mail = mailbox();

  await sendManualEnvelopeNudge(
    sent.userId,
    sent.envelopeId,
    { senderEmail: actor.email, senderName: actor.name },
    { database, emailService: mail.service },
  );
  assert.deepEqual(
    mail.sent.map(({ to }) => to),
    [sent.address("dana")],
  );
  assert.doesNotMatch(mail.sent[0]!.textBody, /replaced|Reason/);
});

test("a signature or a refusal on its way when the document is replaced does not count", async () => {
  for (const work of ["one of two signatures", "the last", "a refusal"]) {
    const sent = await sendNda();
    const riley = await sent.linkOf(0);

    if (work === "the last") {
      await database.query(
        `delete from fields where envelope_id = $1 and signer_id <> $2`,
        [sent.envelopeId, sent.signerIds[0]],
      );
      await database.query(
        `delete from signers where envelope_id = $1 and id <> $2`,
        [sent.envelopeId, sent.signerIds[0]],
      );
    }

    await agree(riley);

    let replaced = false;
    // Right after it has read that Riley agreed, the last thing it checks
    // before it waits for the envelope.
    const pool = afterStatement(
      database,
      (text) => !replaced && text.includes('AS "consentedAt"'),
      async () => {
        replaced = true;
        await replace(sent, await makePdf(3));
      },
    );

    await linkIsDead(
      work === "a refusal"
        ? declineSigningForToken(riley, { reason: "No" }, { database: pool })
        : sign(sent, riley, 0, pool),
    );
    assert.ok(replaced, work);

    const { envelope, trail } = await stateOf(sent);

    assert.equal((envelope[0] as { status: string }).status, "sent", work);
    assert.ok(
      !trail.some(({ event }) => ["declined", "signed"].includes(event)),
      work,
    );
  }
});

async function somethingWaitsForALock() {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const { rowCount } = await database.query(
      `
        select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `,
    );

    if (rowCount) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  throw new Error("Nothing waited.");
}

test("an agreement being given when the document is replaced is recorded before, and does not count", async () => {
  const sent = await sendNda();
  const riley = await sent.linkOf(0);
  let replacement: Promise<unknown> | undefined;
  // Riley's agreement is stored but not yet on record: the replacement waits.
  const pool = afterStatement(
    database,
    (text) => !replacement && text.includes("SET consented_at = $1"),
    async () => {
      replacement = replace(sent, await makePdf(3));
      replacement.catch(() => undefined);
      await somethingWaitsForALock();
    },
  );

  await agree(riley, pool);
  await replacement;
  assert.deepEqual(
    (await trailOf(sent))
      .map(({ event }) => event)
      .filter((event) => ["consented", "document_replaced"].includes(event)),
    ["consented", "document_replaced"],
  );

  const { signers } = await stateOf(sent);

  assert.ok(
    signers.every(
      (signer: { consented_at: number | null }) => signer.consented_at === null,
    ),
  );
  assert.ok((await verifyAuditChain(sent.envelopeId, database)).ok);
});

test("a replacement that comes while someone signs waits, and is refused", async () => {
  const sent = await sendNda();
  const mail = mailbox();
  const client = await database.connect();

  try {
    await client.query("begin");
    await client.query(
      `select 1 from envelopes where id = $1 for no key update`,
      [sent.envelopeId],
    );

    const replacement = replace(sent, await makePdf(3), { mail: mail.service });

    replacement.catch(() => undefined);
    await waitUntilBlockedBy(database, client);
    await client.query(`update signers set status = 'signed' where id = $1`, [
      sent.signerIds[0],
    ]);
    await client.query("commit");
    await assert.rejects(replacement, refused(409, /already signed/));
    assert.equal(mail.sent.length, 0);
  } finally {
    client.release();
  }
});

test("a void that began with the earlier document has the new one on its certificate", async () => {
  const sent = await sendNda();
  const body = await makePdf(3);
  let replaced = false;
  const pool = afterStatement(
    database,
    (text) => !replaced && text.includes("FROM signers"),
    async () => {
      replaced = true;
      await replace(sent, body);
    },
  );

  await voidSentEnvelope(
    sent.userId,
    sent.envelopeId,
    { senderEmail: actor.email, senderName: actor.name },
    { database: pool, storageService },
  );
  assert.ok(replaced);

  const { rows } = await database.query<{ key: string }>(
    `select evidence_key as key from envelopes where id = $1`,
    [sent.envelopeId],
  );
  const evidence = await pdfText(
    (await storageService.getObject(rows[0]!.key)).body,
  );

  assert.ok(evidence.includes("Source PDF: nda-v2.pdf"));
  assert.ok(evidence.includes(`Source document hash: ${sha256(body)}`));
});

test("a page that was opening on the earlier document is not a view of the new one", async () => {
  const sent = await sendNda();
  const riley = await sent.linkOf(0);
  let replaced = false;
  const pool = afterStatement(
    database,
    (text) => !replaced && text.includes("event = 'viewed'"),
    async () => {
      replaced = true;
      await replace(sent, await makePdf(3));
    },
  );

  await getSigningPayloadForToken(riley, { database: pool });
  assert.ok(replaced);
  assert.ok(!(await trailOf(sent)).some(({ event }) => event === "viewed"));
});

test("of two replacements at once, one is made and one set of emails goes out", async () => {
  const sent = await sendNda();
  const mail = mailbox();
  const results = await Promise.allSettled([
    replace(sent, await makePdf(3), { mail: mail.service }),
    replace(sent, await makePdf(3), { mail: mail.service }),
  ]);
  const refusals = results.filter((result) => result.status === "rejected");

  assert.equal(refusals.length, 1);
  assert.ok(refused(409, /in the meantime/)(refusals[0]!.reason));
  assert.equal(mail.sent.length, 2);
  assert.equal(
    (await listEarlierVersions(sent.envelopeId, database)).length,
    1,
  );
});

test("an app hears of it with the reason, and never of a draft's", async () => {
  const endpointId = randomUUID();

  createdEndpoints.push(endpointId);
  await database.query(
    `
      insert into webhook_endpoints
        (id, url, secret_encrypted, events, enabled, created_at, updated_at)
      values ($1, 'https://example.test/hook', 'x',
              array['envelope.document_replaced'], true, 1, 1)
    `,
    [endpointId],
  );

  const heard = async () =>
    (
      await database.query<{ envelopeId: string; reason: string }>(
        `
          select d.envelope_id as "envelopeId", a.metadata->>'reason' as reason
          from webhook_deliveries d join audit_events a on a.id = d.audit_event_id
          where d.endpoint_id = $1 and d.event_type = 'envelope.document_replaced'
        `,
        [endpointId],
      )
    ).rows;
  const userId = await createUser();
  const body = await makePdf(1);
  const { envelope } = await createDraftEnvelope(
    userId,
    { sourcePdf: { body, filename: "nda.pdf" }, title: "NDA" },
    { database, storageService },
  );

  await replaceDraftDocument(
    userId,
    envelope.id,
    {
      replaces: sha256(body),
      sourcePdf: {
        body: await makePdf(1),
        contentType: "application/pdf",
        filename: "nda-v2.pdf",
      },
    },
    actor,
    { database, storageService },
  );
  assert.deepEqual(await heard(), []);

  const sent = await sendNda();

  await replace(sent, await makePdf(3));
  assert.deepEqual(await heard(), [
    { envelopeId: sent.envelopeId, reason: REASON },
  ]);
});

test("the sender sees the fields where they are, who will be told, and afterwards why", async () => {
  const sent = await sendNda();
  const offered = await readSentDocument(sent.envelopeId, database);

  assert.deepEqual(offered?.waiting, ["Riley Recipient", "Casey Second"]);
  assert.deepEqual(
    offered.pages.map(({ pageNumber }) => pageNumber),
    [1, 3],
  );
  assert.deepEqual(
    offered.boxes.map(({ page, signerName }) => [page, signerName]),
    [
      [1, "Riley Recipient"],
      [3, "Casey Second"],
    ],
  );
  await replace(sent, await makePdf(3));

  const detail = await getEnvelopeDetailDataForUser(
    sent.userId,
    sent.envelopeId,
    database,
  );

  assert.match(
    JSON.stringify(detail),
    /Document replaced: nda\.pdf \(3 pages\) by nda-v2\.pdf \(3 pages\) — Wrong company address/,
  );
});
