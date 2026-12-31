// What the site audit trail says of a change to a shared template, in words.
// This file runs in the browser too; template-audit.ts makes the records.

/** One place in a template's signing order, as the trail keeps it. */
export type RecordedTemplateSigner = {
  id: string;
  kind: string;
  name: string;
  step: number;
};

/** `1. "Client", 2. "Manager" (approves)`: two of one number sign together. */
function describeSigners(value: unknown): string {
  return (Array.isArray(value) ? (value as RecordedTemplateSigner[]) : [])
    .map(
      ({ kind, name, step }) =>
        `${String(step)}. "${name}"${kind === "approver" ? " (approves)" : ""}`,
    )
    .join(", ");
}

function describeSignerChange(metadata: Record<string, unknown>): string {
  const now = describeSigners(metadata.signers);
  const before = describeSigners(metadata.previousSigners);
  const removed = Number(metadata.fieldsRemoved ?? 0);

  return [
    `signers: ${now}`,
    now === before
      ? // Only which signer has which name, and so whose fields are whose.
        "(the same names, given to each other's fields)"
      : `(were ${before})`,
    removed > 0
      ? `with ${String(removed)} ${removed === 1 ? "field" : "fields"} removed`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/** What a record says was done to the template, or null when it does not. */
export function describeTemplateChange(
  metadata: Record<string, unknown>,
): string | null {
  const parts = [
    metadata.what === "signers" ? describeSignerChange(metadata) : null,
    metadata.what === "fields" ? "fields" : null,
    typeof metadata.newOwnerEmail === "string"
      ? `to ${metadata.newOwnerEmail}`
      : null,
    metadata.reason === "account_closed"
      ? "as its owner's account was closed"
      : null,
  ].filter(Boolean);

  return parts.length > 0 ? parts.join(", ") : null;
}
