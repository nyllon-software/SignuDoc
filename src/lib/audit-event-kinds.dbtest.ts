import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { exportEnvelopeAuditCsv } from "./audit-export.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { getEnvelopeDetailDataForUser } from "./envelopes.ts";
import {
  listAuditEventsForEnvelope,
  recordAuditEvent,
  verifyAuditChain,
} from "./services/audit.ts";
import { auditEventTypes } from "./types/domain.ts";

// Every kind of audit event the code knows, against the check in a real
// Postgres: a migration that makes the check again can leave one out. Run
// with `npm run test:db`.

let database: pg.Pool;
const userId = randomUUID();

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );
});

after(async () => {
  await database.query(`delete from public."user" where id = $1`, [userId]);
  await database.end();
});

test("the database takes every kind of audit event, and an envelope that has them all can be shown and exported", async () => {
  const envelopeId = randomUUID();

  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at
      ) values ($1, $2, 'Lease', 'sent', $3, 'lease.pdf', 10, 1, $4, 1)
    `,
    [envelopeId, userId, `test/${envelopeId}.pdf`, "a".repeat(64)],
  );

  for (const event of auditEventTypes) {
    await recordAuditEvent(
      { actorType: "system", envelopeId, event },
      database,
    );
  }

  assert.deepEqual(
    (await listAuditEventsForEnvelope(envelopeId, database)).map(
      ({ event }) => event,
    ),
    [...auditEventTypes],
  );
  assert.equal((await verifyAuditChain(envelopeId, database)).ok, true);

  const detail = await getEnvelopeDetailDataForUser(
    userId,
    envelopeId,
    database,
  );
  const said = detail?.timeline.map(({ description }) => description) ?? [];

  assert.equal(said.length, auditEventTypes.length);
  // None is shown by its name in the code.
  assert.ok(!said.some((words) => /_/.test(words)), said.join("\n"));

  const { body } = await exportEnvelopeAuditCsv(userId, envelopeId, database);

  assert.match(body, /intact/);
});
