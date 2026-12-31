import { withUserEmailLegalFooter } from "../services/email-legal-footer.ts";
import type { TransactionalEmailMessage } from "../services/email.ts";
import {
  buildAccountLine,
  buildDeadlineLine,
  buildSharedAddressLine,
  type buildSigningInvitationEmail,
  describeRequestedAction,
  subjectForSigner,
} from "../services/signing-invitation-email.ts";
import { type DbExecutor, queryOne } from "../db/connection.ts";
import { escapeHtml } from "../utils/html.ts";

type ReplacementEmailInput = Omit<
  Parameters<typeof buildSigningInvitationEmail>[0],
  "part11"
> & { reason: string };

const describeReason = (reason: string) => `Reason: ${reason}`;

/**
 * What a reminder says to someone whose document was replaced after they
 * were asked to sign it: the email about that may not have reached them.
 */
export async function readReplacementLine(
  envelopeId: string,
  signerId: string,
  database: DbExecutor,
): Promise<string | null> {
  const last = await queryOne<{ reason: string }>(
    database,
    `
      SELECT metadata->>'reason' AS reason FROM audit_events
      WHERE envelope_id = $1
        AND event = 'document_replaced'
        AND metadata->'signerIds' ? $2
      ORDER BY sequence DESC
      LIMIT 1
    `,
    [envelopeId, signerId],
  );

  return last
    ? `The document was replaced with a new version after you were first asked. ${describeReason(last.reason)}`
    : null;
}

/**
 * To someone who was asked to sign a document that has been replaced since:
 * what happened, why, and their new link. An invitation in every other way,
 * and recorded as one.
 */
export function buildReplacementEmail(
  input: ReplacementEmailInput,
): TransactionalEmailMessage {
  const { envelopeTitle, reason, senderName, signerName, signingUrl } = input;
  const { productName } = input.branding;
  const action = describeRequestedAction(input.role);
  const intro = `${senderName} replaced the document of "${envelopeTitle}" with a new version, which needs your ${action.noun}.`;
  const reasonLine = describeReason(reason);
  const earlierLine =
    "The link you got before no longer works. If you had started, please read the new version and start again.";
  const after = [
    buildSharedAddressLine(signerName, input.sharedAddress),
    buildDeadlineLine(input.expiresAt),
    buildAccountLine(productName, action.accountLine),
    "If you receive a newer invitation or reminder link, use the newest one.",
  ].filter((line) => line !== null);
  const { htmlBody, textBody } = withUserEmailLegalFooter(
    {
      htmlBody: [
        `Hi ${signerName},`,
        intro,
        reasonLine,
        earlierLine,
        null,
        ...after,
      ]
        .map((line) =>
          line === null
            ? `<p><a href="${escapeHtml(signingUrl)}">${escapeHtml(action.linkText)}</a></p>`
            : `<p>${escapeHtml(line)}</p>`,
        )
        .join(""),
      textBody: [
        `Hi ${signerName},`,
        intro,
        reasonLine,
        earlierLine,
        `${action.linkText} here:\n${signingUrl}`,
        ...after,
      ].join("\n\n"),
    },
    input.branding,
  );

  return {
    htmlBody,
    subject: subjectForSigner(
      `New version of "${envelopeTitle}" for your ${action.noun}`,
      signerName,
      input.sharedAddress,
    ),
    template: "signing_invitation",
    textBody,
    to: input.signerEmail,
  };
}
