import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";
import { ZodError } from "zod";

import {
  afterStatement,
  openTestDatabase,
  waitUntilBlockedBy,
} from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import {
  createDraftEnvelope,
  EnvelopeMutationError,
  getEnvelopeDetailDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
  voidSentEnvelope,
} from "./envelopes.ts";
import { duplicateCopyRecipientEmailMessage } from "./schemas/signer.ts";
import { exportSignerData } from "./signer-data.ts";
import { verifyAuditChain } from "./services/audit.ts";
import { issueSigningLink } from "./services/signing-links.ts";
import { getRecipientCertificateKey } from "./services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import { recordSignerConsent, submitSigningForToken } from "./signing.ts";
import {
  addCopyRecipient,
  correctCopyRecipient,
  removeCopyRecipient,
} from "./copy-recipient-changes.ts";

// Changing who gets a copy while a document is out for signature, against a
// real Postgres, real files and the emails as they would go out. Run with
// `npm run test:db`.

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
let storageService: StorageService;
let sourcePdf: Uint8Array;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-copies-"));
  Object.assign(process.env, SETTINGS, {
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    STORAGE_LOCAL_DIR: path.join(workDir, "storage"),
  });
  storageService = createStorageService();

  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);
  sourcePdf = await pdf.save();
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

async function createUser(role = "user"): Promise<string> {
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

/** A document out for Riley's and Casey's signatures, Ann getting a copy. */
async function sendDocument({ copies = true, embedded = false } = {}) {
  const userId = await createUser();
  const run = randomUUID().slice(0, 8);
  const address = (name: string) => `${name}.${run}@example.test`;
  const {
    envelope: { id: envelopeId },
  } = await createDraftEnvelope(
    userId,
    { sourcePdf: { body: sourcePdf, filename: "nda.pdf" }, title: "NDA" },
    { database, storageService },
  );
  const saved = await replaceDraftEnvelopeSigners(
    userId,
    envelopeId,
    {
      copyRecipients: copies
        ? [{ email: address("ann"), name: "Ann Archer" }]
        : [],
      signers: [
        { email: address("riley"), name: "Riley Recipient" },
        { email: address("casey"), name: "Casey Second" },
      ],
    },
    database,
  );
  const signerIds = saved.signers.map((signer) => signer.id!);
  const { fields } = await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: signerIds.map((signerId, index) => ({
        height: 0.05,
        page: 1,
        required: true,
        signerId,
        type: "signature",
        width: 0.3,
        x: 0.1,
        y: 0.1 + index * 0.1,
      })),
    },
    database,
  );

  await sendDraftEnvelope(
    userId,
    envelopeId,
    {
      ...(embedded ? { delivery: "embedded" as const } : {}),
      senderEmail: actor.email,
      senderName: "Sam Sender",
    },
    { database },
  );

  /** Signs as the signer in that place, whose turn it is. */
  async function sign(place: number, through: pg.Pool = database) {
    const link = await issueSigningLink({ expiresInSeconds: 3600 });

    await database.query(
      `
        update signers set signing_token_hash = $1, signing_token_expires_at = $2
        where id = $3
      `,
      [link.tokenHash, link.exp, signerIds[place]],
    );
    await recordSignerConsent(
      link.token,
      { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
      { database },
    );
    await submitSigningForToken(
      link.token,
      {
        clientTimezoneOffsetMinutes: 0,
        fields: [
          {
            fieldId: fields[place]!.id,
            inputMethod: "typed",
            type: "signature",
            value: "A Signature",
          },
        ],
      },
      { database: through },
    );
  }

  return {
    address,
    annId: saved.copyRecipients[0]?.id ?? "",
    envelopeId,
    sign,
    signerIds,
    userId,
  };
}

type Sent = Awaited<ReturnType<typeof sendDocument>>;

const add = (sent: Sent, person: unknown, userId = sent.userId) =>
  addCopyRecipient(userId, sent.envelopeId, person, actor, { database });
const correct = (
  sent: Sent,
  id: string,
  person: unknown,
  userId = sent.userId,
) =>
  correctCopyRecipient(userId, sent.envelopeId, id, person, actor, {
    database,
  });
const remove = (sent: Sent, id: string, userId = sent.userId) =>
  removeCopyRecipient(userId, sent.envelopeId, id, actor, { database });

function refused(statusCode: number, message?: RegExp | string) {
  return (error: unknown) => {
    assert.ok(error instanceof EnvelopeMutationError, String(error));
    assert.equal(error.statusCode, statusCode, error.message);

    if (typeof message === "string") {
      assert.equal(error.message, message);
    } else if (message) {
      assert.match(error.message, message);
    }

    return true;
  };
}

async function listed({ envelopeId, userId }: Sent) {
  const detail = await getEnvelopeDetailDataForUser(
    userId,
    envelopeId,
    database,
  );

  return detail!.copyRecipients.map(({ email, name }) => ({ email, name }));
}

async function eventsOf({ envelopeId }: Sent, event: string) {
  const result = await database.query<{
    actor_email: string;
    ip_address: string;
    metadata: Record<string, unknown>;
    user_agent: string;
  }>(
    `
      select actor_email, ip_address, metadata, user_agent from audit_events
      where envelope_id = $1 and event = $2
      order by sequence
    `,
    [envelopeId, event],
  );

  return result.rows;
}

/** Who was sent the finished document. */
async function finishedDocumentSentTo({ address }: Sent): Promise<string[]> {
  const outbox = process.env.EMAIL_CAPTURE_DIR!;
  const domainPart = address("").slice(1);
  const emails = await Promise.all(
    (await readdir(outbox)).map(
      async (file) =>
        JSON.parse(await readFile(path.join(outbox, file), "utf8")) as {
          attachments?: unknown[];
          to: string | string[];
        },
    ),
  );

  return emails
    .filter(({ attachments }) => (attachments?.length ?? 0) > 0)
    .flatMap(({ to }) => to)
    .filter((to) => to.endsWith(domainPart))
    .sort();
}

async function certificatesOf({ envelopeId }: Sent) {
  const result = await database.query<{ evidence_key: string }>(
    `select evidence_key from envelopes where id = $1`,
    [envelopeId],
  );
  const key = result.rows[0]!.evidence_key;
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const read = async (certificateKey: string) => {
    const document = await pdfjs.getDocument({
      data: new Uint8Array(
        (await storageService.getObject(certificateKey)).body,
      ),
      useSystemFonts: false,
      verbosity: 0,
    }).promise;
    const words: string[] = [];

    for (let page = 1; page <= document.numPages; page += 1) {
      const content = await (await document.getPage(page)).getTextContent();

      words.push(
        ...content.items.map((item: { str?: string }) => item.str ?? ""),
      );
    }

    await document.destroy();

    return words.join(" ").replace(/\s+/g, " ");
  };

  return {
    full: await read(key),
    redacted: await read(getRecipientCertificateKey(key)),
  };
}

test("people are added, corrected and removed until everyone has signed, and it is all on record", async () => {
  const sent = await sendDocument();
  const { address } = sent;

  // Who got a copy at the start is on the record of the sending.
  assert.deepEqual((await eventsOf(sent, "sent"))[0]!.metadata.copyRecipients, [
    { email: address("ann"), name: "Ann Archer", signerId: sent.annId },
  ]);

  const bo = await add(sent, {
    email: ` ${address("BO")} `,
    name: "  Bo Baker ",
  });

  await sent.sign(0);
  await correct(sent, sent.annId, {
    email: address("anna"),
    name: "Anna Archer",
  });
  await add(sent, { email: address("cy"), name: "Cy Clark" });
  await remove(sent, bo.id);
  assert.deepEqual(await listed(sent), [
    { email: address("anna"), name: "Anna Archer" },
    { email: address("cy"), name: "Cy Clark" },
  ]);

  const records = await eventsOf(sent, "copy_recipient_changed");

  assert.deepEqual(
    records.map(({ metadata }) => metadata),
    [
      {
        change: "added",
        recipient: bo.email,
        recipientName: "Bo Baker",
        signerId: bo.id,
      },
      {
        change: "corrected",
        previousEmail: address("ann"),
        previousName: "Ann Archer",
        recipient: address("anna"),
        recipientName: "Anna Archer",
        signerId: sent.annId,
      },
      {
        change: "added",
        recipient: address("cy"),
        recipientName: "Cy Clark",
        signerId: records[2]!.metadata.signerId,
      },
      {
        change: "removed",
        recipient: bo.email,
        recipientName: "Bo Baker",
        signerId: bo.id,
      },
    ],
  );
  assert.deepEqual(
    { ...records[0], metadata: null },
    {
      actor_email: actor.email,
      ip_address: actor.ipAddress,
      metadata: null,
      user_agent: actor.userAgent,
    },
  );

  // Nobody has heard of it so far.
  assert.deepEqual(await finishedDocumentSentTo(sent), []);
  await sent.sign(1);
  assert.deepEqual(await finishedDocumentSentTo(sent), [
    address("anna"),
    address("casey"),
    address("cy"),
    address("riley"),
  ]);
  assert.equal((await verifyAuditChain(sent.envelopeId, database)).ok, true);

  const { full, redacted } = await certificatesOf(sent);
  const compact = (text: string) => text.replaceAll(" ", "");

  assert.ok(full.includes("Copy recipient changed"));
  assert.ok(
    compact(full).includes(
      compact(`Copy recipient removed: Bo Baker <${bo.email}>`),
    ),
  );
  assert.ok(
    compact(full).includes(
      compact(
        `to get a copy once everyone has signed: Ann Archer <${address("ann")}>`,
      ),
    ),
  );
  assert.ok(redacted.includes("Copy recipient removed: Bo Baker"));
  assert.ok(
    redacted.includes(
      "Copy recipient corrected from Ann Archer to Anna Archer",
    ),
  );

  for (const name of ["ann", "anna", "cy", "bo"]) {
    assert.ok(!compact(redacted).includes(address(name)), name);
  }
});

test("a change that says what is there already is no change", async () => {
  const sent = await sendDocument();

  await correct(sent, sent.annId, {
    email: sent.address("ann"),
    name: "Ann Archer",
  });
  assert.deepEqual(await eventsOf(sent, "copy_recipient_changed"), []);
});

test("one address is on a document once, and ten people at most get a copy", async () => {
  const sent = await sendDocument();
  const taken = refused(400, duplicateCopyRecipientEmailMessage);

  for (const name of ["ann", "RILEY", "casey"]) {
    await assert.rejects(
      add(sent, { email: sent.address(name), name: "Someone Else" }),
      taken,
    );
  }

  await assert.rejects(
    correct(sent, sent.annId, {
      email: sent.address("riley"),
      name: "Ann Archer",
    }),
    taken,
  );
  // Another spelling of the person's own address is no other person.
  await correct(sent, sent.annId, {
    email: sent.address("ANN"),
    name: "Ann Archer",
  });

  // Two pages open at once add the same person: one of them does.
  const twice = await Promise.allSettled(
    [1, 2].map(() => add(sent, { email: sent.address("bo"), name: "Bo" })),
  );

  assert.deepEqual(twice.map(({ status }) => status).sort(), [
    "fulfilled",
    "rejected",
  ]);

  for (let place = 3; place <= 10; place += 1) {
    await add(sent, {
      email: sent.address(`p${String(place)}`),
      name: `Person ${String(place)}`,
    });
  }

  await assert.rejects(
    add(sent, { email: sent.address("p11"), name: "Person 11" }),
    refused(400, "At most 10 people can get a copy."),
  );
  assert.equal((await listed(sent)).length, 10);

  for (const person of [
    { email: "not an address", name: "Bo" },
    { email: sent.address("x"), name: " " },
    null,
  ]) {
    await assert.rejects(add(sent, person), ZodError);
  }
});

test("only the sender changes it, and a signer cannot be changed this way", async () => {
  const sent = await sendDocument();
  const bo = { email: sent.address("bo"), name: "Bo Baker" };
  const notFound = refused(404, "Envelope not found.");

  for (const someone of [await createUser(), await createUser("admin")]) {
    await assert.rejects(add(sent, bo, someone), notFound);
    await assert.rejects(correct(sent, sent.annId, bo, someone), notFound);
    await assert.rejects(remove(sent, sent.annId, someone), notFound);
  }

  const other = await sendDocument();

  for (const id of [sent.signerIds[0]!, other.annId, randomUUID()]) {
    await assert.rejects(correct(sent, id, bo), refused(404, /no longer/));
    await assert.rejects(remove(sent, id), refused(404, /no longer/));
  }

  assert.deepEqual(await listed(sent), [
    { email: sent.address("ann"), name: "Ann Archer" },
  ]);
  assert.deepEqual(await eventsOf(sent, "copy_recipient_changed"), []);
});

test("it is refused before sending, once it is over, and in Part 11 mode", async () => {
  const sent = await sendDocument();
  const bo = { email: sent.address("bo"), name: "Bo Baker" };

  for (const [status, message] of [
    ["draft", /still a draft/],
    ["completed", /Everyone has signed/],
    ["declined", /no longer out for signature/],
    ["voided", /no longer out for signature/],
  ] as const) {
    await database.query(`update envelopes set status = $1 where id = $2`, [
      status,
      sent.envelopeId,
    ]);
    await assert.rejects(add(sent, bo), refused(409, message));
    await assert.rejects(correct(sent, sent.annId, bo), refused(409, message));
    await assert.rejects(remove(sent, sent.annId), refused(409, message));
  }

  await database.query(
    `update envelopes set status = 'sent', part11 = true where id = $1`,
    [sent.envelopeId],
  );
  await assert.rejects(add(sent, bo), refused(409, /Part 11/));
  assert.deepEqual(await eventsOf(sent, "copy_recipient_changed"), []);
});

test("a change just before the last signature is finished counts", async () => {
  const sent = await sendDocument();
  let changed = false;

  await sent.sign(0);

  // The document has been read and checked, and the transaction that
  // finishes it is about to begin.
  await sent.sign(
    1,
    afterStatement(
      database,
      (text) => text === "BEGIN" && !changed,
      async () => {
        changed = true;
        await remove(sent, sent.annId);
        await add(sent, { email: sent.address("bo"), name: "Bo Baker" });
      },
    ),
  );
  assert.ok(changed);
  assert.deepEqual(await finishedDocumentSentTo(sent), [
    sent.address("bo"),
    sent.address("casey"),
    sent.address("riley"),
  ]);

  const { full } = await certificatesOf(sent);

  assert.ok(full.includes("Copy recipient removed: Ann Archer"));
  assert.ok(full.includes("Copy recipient added: Bo Baker"));
});

test("a change that comes while the document is being finished waits, and is refused", async () => {
  const sent = await sendDocument();

  await sent.sign(0);

  const holder = await database.connect();
  let late: Promise<unknown> | undefined;

  try {
    // What finishing does: the envelope's row first, then the rest.
    await holder.query("BEGIN");
    await holder.query(
      `select id from envelopes where id = $1 for no key update`,
      [sent.envelopeId],
    );
    late = add(sent, { email: sent.address("bo"), name: "Bo Baker" });
    late.catch(() => undefined);
    await waitUntilBlockedBy(database, holder);
    await holder.query(
      `update envelopes set status = 'completed', completed_at = 1 where id = $1`,
      [sent.envelopeId],
    );
    await holder.query("COMMIT");
  } finally {
    holder.release();
  }

  await assert.rejects(late, refused(409, /Everyone has signed/));
  assert.deepEqual(await listed(sent), [
    { email: sent.address("ann"), name: "Ann Archer" },
  ]);
});

test("a signer's data request does not give away who else gets a copy", async () => {
  const sent = await sendDocument();
  const riley = await exportSignerData(sent.address("riley"), database);

  assert.ok(riley.auditEvents.some(({ event }) => event === "sent"));
  assert.ok(!JSON.stringify(riley).includes(sent.address("ann")));

  // The person's own record is theirs.
  await correct(sent, sent.annId, {
    email: sent.address("ann"),
    name: "Ann B. Archer",
  });

  const ann = await exportSignerData(sent.address("ann"), database);

  assert.deepEqual(
    ann.auditEvents.map(({ event }) => event),
    ["copy_recipient_changed"],
  );
});

test("a document sent without copies says nothing of them, and the first can be added", async () => {
  const sent = await sendDocument({ copies: false });

  assert.ok(!("copyRecipients" in (await eventsOf(sent, "sent"))[0]!.metadata));
  await add(sent, { email: sent.address("bo"), name: "Bo Baker" });
  assert.deepEqual(await listed(sent), [
    { email: sent.address("bo"), name: "Bo Baker" },
  ]);
});

test("it works for a document that another app shows its signers", async () => {
  const origin = `https://${randomUUID()}.example.test`;

  await database.query(
    `insert into embed_allowed_origins (origin, created_at) values ($1, 1)`,
    [origin],
  );

  const sent = await sendDocument({ embedded: true }).finally(() =>
    database.query(`delete from embed_allowed_origins where origin = $1`, [
      origin,
    ]),
  );

  await add(sent, { email: sent.address("bo"), name: "Bo Baker" });
  await remove(sent, sent.annId);
  await sent.sign(0);
  await sent.sign(1);

  const told = await finishedDocumentSentTo(sent);

  assert.ok(told.includes(sent.address("bo")));
  assert.ok(!told.includes(sent.address("ann")));
});

test("a voided document's certificate does not say that anyone got a copy", async () => {
  const sent = await sendDocument();

  await voidSentEnvelope(
    sent.userId,
    sent.envelopeId,
    {
      reason: "Wrong terms",
      senderEmail: actor.email,
      senderName: "Sam Sender",
    },
    { database },
  );

  const { full } = await certificatesOf(sent);

  assert.match(full, /to get a copy once everyone has signed: Ann Archer/);
  assert.doesNotMatch(full, /copies of the finished document/);
  assert.deepEqual(await finishedDocumentSentTo(sent), []);
});
