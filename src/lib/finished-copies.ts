import type { Branding } from "./branding.ts";
import { emailSchema } from "./schemas/common.ts";
import { withUserEmailLegalFooter } from "./services/email-legal-footer.ts";
import { escapeHtml } from "./utils/html.ts";

// Copies of every finished document for the organization's own records: the
// signed PDF and its certificate, emailed to the addresses an administrator
// set under Settings, Organization, whoever sent the document.

export const MAX_FINISHED_COPY_ADDRESSES = 10;

/** Splits "a@acme.com, b@acme.com" into addresses, and what is not one. */
export function parseFinishedCopyAddresses(value: string): {
  addresses: string[];
  invalid: string[];
} {
  const addresses = new Set<string>();
  const invalid: string[] = [];

  for (const entry of value.split(/[\s,;]+/).filter(Boolean)) {
    const parsed = emailSchema.safeParse(entry);

    if (parsed.success) {
      addresses.add(parsed.data.toLowerCase());
    } else {
      invalid.push(entry);
    }
  }

  return { addresses: [...addresses], invalid };
}

/**
 * Who hears that a document is finished, besides its signers and copy
 * recipients. An address that already gets the document as one of those is
 * not sent it twice. The sender is left out only when there is another
 * address to tell, so that a finished document never goes unnoticed.
 */
export function planFinishedNotices(input: {
  alreadySentTo: readonly string[];
  emailSenderWhenFinished: boolean;
  finishedCopyAddresses: readonly string[];
}): { copyAddresses: string[]; emailSender: boolean } {
  const alreadySentTo = new Set(
    input.alreadySentTo.map((address) => address.toLowerCase()),
  );

  return {
    copyAddresses: input.finishedCopyAddresses.filter(
      (address) => !alreadySentTo.has(address.toLowerCase()),
    ),
    emailSender:
      input.emailSenderWhenFinished || input.finishedCopyAddresses.length === 0,
  };
}

export function buildFinishedCopyEmail(input: {
  /** The files fit in the email. Without them, the link is the only copy. */
  attached: boolean;
  branding: Branding;
  envelopeTitle: string;
  envelopeUrl: string;
  senderEmail: string;
  senderName: string;
  signers: readonly { email: string; name: string }[];
  to: string;
}) {
  const subject = `"${input.envelopeTitle}" is fully signed`;
  const sender = `${input.senderName} (${input.senderEmail})`;
  const signers = input.signers.map(
    (signer) => `${signer.name} (${signer.email})`,
  );
  const filesLine = input.attached
    ? "The signed document and its certificate are attached."
    : "The signed document and its certificate are too large to attach. Download them from the envelope's page.";
  const textBody = [
    `"${input.envelopeTitle}", sent by ${sender}, has been fully signed.`,
    "",
    "Signed by:",
    ...signers.map((signer) => `- ${signer}`),
    "",
    filesLine,
    "",
    "Open the envelope (you need an account that can see it):",
    input.envelopeUrl,
  ].join("\n");
  const htmlBody = [
    `<p>&ldquo;${escapeHtml(input.envelopeTitle)}&rdquo;, sent by ${escapeHtml(sender)}, has been fully signed.</p>`,
    `<p>Signed by:</p><ul>${signers.map((signer) => `<li>${escapeHtml(signer)}</li>`).join("")}</ul>`,
    `<p>${escapeHtml(filesLine)}</p>`,
    `<p><a href="${escapeHtml(input.envelopeUrl)}">Open the envelope</a> (you need an account that can see it)</p>`,
  ].join("");
  const legalFooter = withUserEmailLegalFooter(
    { htmlBody, textBody },
    input.branding,
  );

  return {
    htmlBody: legalFooter.htmlBody,
    subject,
    template: "completion_notification" as const,
    textBody: legalFooter.textBody,
    to: input.to,
  };
}
