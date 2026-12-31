import {
  type DbExecutor,
  getDb,
  queryMany,
  queryOne,
} from "./db/connection.ts";

// An embedded envelope emails nobody an invitation: the app that shows the
// signing page starts every signer's turn. Sent with emailLaterSteps, only
// the first step signs in the app. Every later signer is emailed an
// invitation when their turn comes, and can be reminded, like the signer of
// an ordinary envelope (signers.invited_by_email). Set once, when the
// envelope is sent, and never changed after that.

/** Why the envelope cannot be sent with emailLaterSteps, or null. */
export function describeLaterStepsProblem(input: {
  delivery?: "email" | "embedded";
  emailLaterSteps?: boolean;
}): string | null {
  return input.emailLaterSteps && input.delivery !== "embedded"
    ? 'emailLaterSteps is only for delivery "embedded": without it every signer is emailed already.'
    : null;
}

/** Marks everyone after the first step to be emailed, as it is sent. */
export async function markLaterSigners(
  tx: DbExecutor,
  envelopeId: string,
  firstSigners: ReadonlyArray<{ id: string }>,
): Promise<void> {
  await tx.query(
    `
      UPDATE signers SET invited_by_email = true
      WHERE envelope_id = $1
        AND role IN ('signer', 'approver')
        AND id <> ALL($2::text[])
    `,
    [envelopeId, firstSigners.map((signer) => signer.id)],
  );
}

/** The signers of an envelope who are emailed their link. */
export async function findEmailedSigners(
  envelopeId: string,
  database: DbExecutor = getDb(),
): Promise<Set<string>> {
  const rows = await queryMany<{ id: string }>(
    database,
    `SELECT id FROM signers WHERE envelope_id = $1 AND invited_by_email`,
    [envelopeId],
  );

  return new Set(rows.map((row) => row.id));
}

/** Whether this signer of an embedded envelope is emailed their link. */
export async function isEmailedSigner(
  signerId: string,
  database: DbExecutor = getDb(),
): Promise<boolean> {
  const row = await queryOne<{ emailed: boolean }>(
    database,
    `SELECT invited_by_email AS emailed FROM signers WHERE id = $1`,
    [signerId],
  );

  return row?.emailed ?? false;
}

/** Whether an envelope waits on a signer who was emailed their link. */
export async function isWaitingOnEmailedSigner(
  envelopeId: string,
  database: DbExecutor = getDb(),
): Promise<boolean> {
  const row = await queryOne<{ waiting: boolean }>(
    database,
    `
      SELECT EXISTS (
        SELECT 1 FROM signers
        WHERE envelope_id = $1 AND status = 'notified' AND invited_by_email
      ) AS waiting
    `,
    [envelopeId],
  );

  return row?.waiting ?? false;
}
