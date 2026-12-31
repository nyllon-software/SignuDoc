import { getBranding } from "../settings.ts";
import { type DbExecutor, type DbPool, queryMany } from "../db/connection.ts";
import {
  isEnvelopeExpired,
  signingLinkLifetimeSeconds,
} from "../envelope-deadline.ts";
import { EnvelopeMutationError } from "../envelopes.ts";
import { signersSharingEmail } from "../schemas/signer.ts";
import { recordAuditEvent, recordEmailSent } from "../services/audit.ts";
import {
  createEmailService,
  EMAIL_NOT_CONNECTED_MESSAGE,
  type EmailService,
  isEmailNotConnectedError,
  resolveEmailAddresses,
} from "../services/email.ts";
import { issueSigningLink } from "../services/signing-links.ts";
import type { StorageService } from "../services/storage.ts";
import { describePageProblem, type PageSize } from "./pages.ts";
import {
  type Actor,
  type HeldEnvelope,
  type NewDocument,
  replaceDocument,
  type SourcePdf,
} from "./replace.ts";
import { buildReplacementEmail } from "./replacement-email.ts";

// Replacing the PDF of an envelope that is out for signature, while nobody
// has signed. Whoever has been asked to sign gets an email with the reason
// and a new link. The link they had stops working, so nobody signs the
// earlier file, and their agreement to sign electronically and the code they
// typed no longer count. Fields stay where they are, so each page with a
// field has to be there in the new file, as large as before.

export type ReplacedSentDocument = NewDocument & {
  /** Who was emailed the new link, and who could not be. */
  notTold: string[];
  told: string[];
};

type Signer = {
  email: string;
  id: string;
  name: string;
  role: string;
  status: string;
};

const VOID_INSTEAD =
  "Void this envelope, copy it to a new draft and replace the document there.";

/** Why the document of this envelope cannot be replaced now, or null. */
export function describeSentObstacle(
  envelope: Pick<
    HeldEnvelope,
    "delivery" | "expiresAt" | "part11" | "signatureLevel" | "status"
  >,
  signers: readonly { status: string }[],
  now: number,
): string | null {
  if (envelope.status !== "sent") {
    return "This envelope is no longer out for signature, so its document cannot be replaced.";
  }

  if (
    signers.some(({ status }) => status !== "pending" && status !== "notified")
  ) {
    return `Someone has already signed or approved this document, so it cannot be replaced. ${VOID_INSTEAD}`;
  }

  if (envelope.delivery === "embedded") {
    return `This envelope is signed in another app, which holds the signing link, so its document cannot be replaced here. ${VOID_INSTEAD}`;
  }

  if (envelope.part11 || envelope.signatureLevel !== "simple") {
    return `The document of an envelope sent in Part 11 mode, or for an advanced or qualified signature, cannot be replaced. ${VOID_INSTEAD}`;
  }

  return isEnvelopeExpired(envelope, now)
    ? "This envelope's deadline has passed. Set a new deadline before you replace the document."
    : null;
}

/** The pages that have fields, with the size they were placed on. */
export async function listPagesWithFields(
  envelopeId: string,
  database: DbExecutor,
): Promise<PageSize[]> {
  return queryMany<PageSize>(
    database,
    `
      SELECT
        page_number AS "pageNumber",
        width_pt AS "widthPt",
        height_pt AS "heightPt"
      FROM envelope_pages
      WHERE envelope_id = $1
        AND page_number IN (SELECT page FROM fields WHERE envelope_id = $1)
      ORDER BY page_number
    `,
    [envelopeId],
  );
}

function openMailer(
  addresses: Awaited<ReturnType<typeof resolveEmailAddresses>>,
): EmailService {
  try {
    return createEmailService({
      resolveAddresses: () => Promise.resolve(addresses),
    });
  } catch (error) {
    if (isEmailNotConnectedError(error)) {
      throw new EnvelopeMutationError(EMAIL_NOT_CONNECTED_MESSAGE, 503);
    }

    throw error;
  }
}

/** Takes away the link a signer has, and everything done with it. */
async function giveNewLink(
  tx: DbExecutor,
  signerId: string,
  expiresAt: number | null,
  now: number,
): Promise<string> {
  const link = await issueSigningLink({
    expiresInSeconds: signingLinkLifetimeSeconds(expiresAt, now),
    issuedAt: now,
  });

  await tx.query(
    `
      UPDATE signers
      SET
        signing_token_hash = $2,
        signing_token_expires_at = $3,
        last_notified_at = $4,
        last_nudged_at = NULL,
        consented_at = NULL,
        email_code_hash = NULL,
        email_code_expires_at = NULL,
        email_code_attempts = 0,
        email_code_sent_at = NULL,
        updated_at = $4
      WHERE id = $1
    `,
    [signerId, link.tokenHash, link.exp, now],
  );

  return link.url;
}

export async function replaceSentDocument(
  userId: string,
  envelopeId: string,
  input: {
    /** Why, for the people who sign and on record. */
    reason: string;
    /** The SHA-256 of the document the sender was looking at. */
    replaces: string;
    sourcePdf: SourcePdf;
  },
  actor: Actor & { name: string },
  {
    database,
    emailService,
    storageService,
  }: {
    database?: DbPool;
    emailService?: EmailService;
    storageService?: StorageService;
  } = {},
): Promise<ReplacedSentDocument> {
  const { reason, replaces, sourcePdf } = input;
  // Read before the envelope is held, as when a signer is corrected: a
  // read inside the transaction can need a second connection.
  const branding = await getBranding();
  const mailer = emailService ?? openMailer(await resolveEmailAddresses());

  const { document, title, expiresAt, waiting } = await replaceDocument(
    { database, envelopeId, replaces, sourcePdf, storageService, userId },
    async ({ held, imported, now, putInPlace, tx }) => {
      const signers = await queryMany<Signer>(
        tx,
        `
          SELECT id, name, email, role, status FROM signers
          WHERE envelope_id = $1 AND role IN ('signer', 'approver')
          ORDER BY sign_order, id
        `,
        [envelopeId],
      );
      const obstacle = describeSentObstacle(held, signers, now);

      if (obstacle) {
        throw new EnvelopeMutationError(obstacle, 409);
      }

      const pagesWithFields = await listPagesWithFields(envelopeId, tx);
      const { document, record } = await putInPlace();
      const pageProblem = describePageProblem(pagesWithFields, imported.pages);

      if (pageProblem) {
        throw new EnvelopeMutationError(`${pageProblem} ${VOID_INSTEAD}`, 409);
      }

      const sharing = signersSharingEmail(signers);
      const waiting = [];

      for (const signer of signers) {
        if (signer.status === "notified") {
          waiting.push({
            ...signer,
            sharedAddress: sharing.has(signer.id),
            signingUrl: await giveNewLink(tx, signer.id, held.expiresAt, now),
          });
        }
      }

      await recordAuditEvent(
        {
          actorEmail: actor.email,
          actorType: "sender",
          createdAt: now,
          envelopeId,
          event: "document_replaced",
          ipAddress: actor.ipAddress ?? null,
          metadata: {
            ...record,
            reason,
            // Whose links and agreements no longer count.
            signerIds: waiting.map(({ id }) => id),
            whileSent: true,
          },
          userAgent: actor.userAgent ?? null,
        },
        tx,
      );

      return {
        document,
        expiresAt: held.expiresAt,
        title: held.title,
        waiting,
      };
    },
  );
  const told: string[] = [];
  const notTold: string[] = [];

  // Only now that the change is stored: an email that says so is never wrong,
  // and its link works. Whoever cannot be reached gets a new link and the
  // reason with a reminder.
  for (const signer of waiting) {
    try {
      const { messageId } = await mailer.send(
        buildReplacementEmail({
          branding,
          envelopeTitle: title,
          expiresAt,
          reason,
          role: signer.role === "approver" ? "approver" : "signer",
          senderName: actor.name,
          sharedAddress: signer.sharedAddress,
          signerEmail: signer.email,
          signerName: signer.name,
          signingUrl: signer.signingUrl,
        }),
      );

      told.push(signer.name);
      await recordEmailSent(
        {
          envelopeId,
          messageId,
          recipient: signer.email,
          signerId: signer.id,
          template: "signing_invitation",
        },
        database,
      );
    } catch (error) {
      notTold.push(signer.name);
      console.error(
        `Failed to email the new document of envelope ${envelopeId} to signer ${signer.id}:`,
        error,
      );
    }
  }

  return { ...document, notTold, told };
}
