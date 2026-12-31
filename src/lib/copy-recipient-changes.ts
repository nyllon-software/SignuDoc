import { randomUUID } from "node:crypto";

import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import { EnvelopeMutationError } from "./envelopes.ts";
import {
  copyRecipientSchema,
  type CopyRecipientRecord,
  duplicateCopyRecipientEmailMessage,
} from "./schemas/signer.ts";
import { recordAuditEvent } from "./services/audit.ts";
import { MAX_COPY_RECIPIENTS_PER_ENVELOPE } from "./types/domain.ts";

// Changing who gets a copy of the finished document while the envelope is
// out for signature. Nothing the signers agreed to changes, and copy
// recipients are written to only once everyone has signed, so this may be
// done until then, after some have signed too. One person at a time: two
// pages open at once cannot undo each other's work, and the audit trail
// says one thing for each change.

const personSchema = copyRecipientSchema.omit({ id: true });

/** Copy recipients are numbered from 501, after any signer (envelopes.ts). */
const LAST_SIGNER_ORDER = 500;

/** Who asked for it, for the audit trail. */
export type CopyRecipientChangeActor = {
  email: string;
  ipAddress?: string | null;
  userAgent?: string | null;
};

type ChangeOptions = { database?: DbPool; nowUnixTimestamp?: number };

type Change =
  | { change: "added" | "removed"; person: CopyRecipientRecord }
  | {
      change: "corrected";
      person: CopyRecipientRecord;
      previous: CopyRecipientRecord;
    };

const NO_LONGER_LISTED_MESSAGE =
  "This person no longer gets a copy. Reload the page to see who does.";

function describeRefusal(status: string): string {
  switch (status) {
    case "draft":
      return "This envelope is still a draft. Change who gets a copy on its Signers step.";
    case "completed":
      return "Everyone has signed and the copies have been sent. To give it to someone else, download it and send it to them.";
    default:
      return "This envelope is no longer out for signature, so no copies will be sent.";
  }
}

/**
 * Makes one change with the envelope's row locked. Finishing the document
 * takes the same lock and reads the copy recipients under it, so a change
 * is either on the certificate and in the emails, or refused here.
 */
async function changeSentEnvelope(
  userId: string,
  envelopeId: string,
  actor: CopyRecipientChangeActor,
  {
    database = getDb(),
    nowUnixTimestamp = Math.floor(Date.now() / 1000),
  }: ChangeOptions,
  make: (tx: DbExecutor, now: number) => Promise<Change | null>,
): Promise<void> {
  await withTransaction(async (tx) => {
    const envelope = await queryOne<{ part11: boolean; status: string }>(
      tx,
      `
        SELECT part11, status FROM envelopes
        WHERE id = $1 AND user_id = $2
        FOR NO KEY UPDATE
      `,
      [envelopeId, userId],
    );

    if (!envelope) {
      throw new EnvelopeMutationError("Envelope not found.", 404);
    }

    if (envelope.status !== "sent") {
      throw new EnvelopeMutationError(describeRefusal(envelope.status), 409);
    }

    if (envelope.part11) {
      throw new EnvelopeMutationError(
        "This envelope was sent in Part 11 mode, so who gets a copy cannot be changed.",
        409,
      );
    }

    const made = await make(tx, nowUnixTimestamp);

    if (!made) {
      return;
    }

    await tx.query(`UPDATE envelopes SET updated_at = $1 WHERE id = $2`, [
      nowUnixTimestamp,
      envelopeId,
    ]);
    await recordAuditEvent(
      {
        actorEmail: actor.email,
        actorType: "sender",
        createdAt: nowUnixTimestamp,
        envelopeId,
        event: "copy_recipient_changed",
        ipAddress: actor.ipAddress ?? null,
        metadata: {
          change: made.change,
          recipient: made.person.email,
          recipientName: made.person.name,
          signerId: made.person.id,
          ...(made.change === "corrected"
            ? {
                previousEmail: made.previous.email,
                previousName: made.previous.name,
              }
            : {}),
        },
        userAgent: actor.userAgent ?? null,
      },
      tx,
    );
  }, database);
}

async function readCopyRecipient(
  tx: DbExecutor,
  envelopeId: string,
  recipientId: string,
): Promise<CopyRecipientRecord> {
  const recipient = await queryOne<CopyRecipientRecord>(
    tx,
    `
      SELECT email, id, name FROM signers
      WHERE envelope_id = $1 AND id = $2 AND role = 'cc'
      FOR NO KEY UPDATE
    `,
    [envelopeId, recipientId],
  );

  if (!recipient) {
    throw new EnvelopeMutationError(NO_LONGER_LISTED_MESSAGE, 404);
  }

  return recipient;
}

/** A copy recipient shares an address with nobody else on the envelope. */
async function assertAddressIsFree(
  tx: DbExecutor,
  envelopeId: string,
  email: string,
  exceptId: string | null,
): Promise<void> {
  const taken = await queryOne(
    tx,
    `
      SELECT id FROM signers
      WHERE envelope_id = $1
        AND lower(email) = lower($2)
        AND id IS DISTINCT FROM $3
      LIMIT 1
    `,
    [envelopeId, email, exceptId],
  );

  if (taken) {
    throw new EnvelopeMutationError(duplicateCopyRecipientEmailMessage, 400);
  }
}

export async function addCopyRecipient(
  userId: string,
  envelopeId: string,
  input: unknown,
  actor: CopyRecipientChangeActor,
  options: ChangeOptions = {},
): Promise<CopyRecipientRecord> {
  const person = { id: randomUUID(), ...personSchema.parse(input) };

  await changeSentEnvelope(
    userId,
    envelopeId,
    actor,
    options,
    async (tx, now) => {
      const listed = await queryOne<{ last: number; total: number }>(
        tx,
        `
          SELECT
            count(*) FILTER (WHERE role = 'cc')::int AS total,
            COALESCE(max(sign_order), 0)::int AS last
          FROM signers
          WHERE envelope_id = $1
        `,
        [envelopeId],
      );

      if ((listed?.total ?? 0) >= MAX_COPY_RECIPIENTS_PER_ENVELOPE) {
        throw new EnvelopeMutationError(
          `At most ${String(MAX_COPY_RECIPIENTS_PER_ENVELOPE)} people can get a copy.`,
          400,
        );
      }

      await assertAddressIsFree(tx, envelopeId, person.email, null);
      await tx.query(
        `
          INSERT INTO signers (
            id, envelope_id, name, email, sign_order, status, role,
            created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, 'pending', 'cc', $6, $6)
        `,
        [
          person.id,
          envelopeId,
          person.name,
          person.email,
          Math.max(listed?.last ?? 0, LAST_SIGNER_ORDER) + 1,
          now,
        ],
      );

      return { change: "added", person };
    },
  );

  return person;
}

export async function correctCopyRecipient(
  userId: string,
  envelopeId: string,
  recipientId: string,
  input: unknown,
  actor: CopyRecipientChangeActor,
  options: ChangeOptions = {},
): Promise<CopyRecipientRecord> {
  const person = { id: recipientId, ...personSchema.parse(input) };

  await changeSentEnvelope(
    userId,
    envelopeId,
    actor,
    options,
    async (tx, now) => {
      const previous = await readCopyRecipient(tx, envelopeId, recipientId);

      if (previous.name === person.name && previous.email === person.email) {
        return null;
      }

      await assertAddressIsFree(tx, envelopeId, person.email, recipientId);
      await tx.query(
        `
          UPDATE signers SET name = $1, email = $2, updated_at = $3
          WHERE id = $4 AND envelope_id = $5
        `,
        [person.name, person.email, now, recipientId, envelopeId],
      );

      return { change: "corrected", person, previous };
    },
  );

  return person;
}

export async function removeCopyRecipient(
  userId: string,
  envelopeId: string,
  recipientId: string,
  actor: CopyRecipientChangeActor,
  options: ChangeOptions = {},
): Promise<void> {
  await changeSentEnvelope(userId, envelopeId, actor, options, async (tx) => {
    const person = await readCopyRecipient(tx, envelopeId, recipientId);

    await tx.query(`DELETE FROM signers WHERE id = $1 AND envelope_id = $2`, [
      recipientId,
      envelopeId,
    ]);

    return { change: "removed", person };
  });
}
