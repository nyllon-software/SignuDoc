import { storedPrefill } from "./prefill.ts";

/**
 * What a locked field is signed with: the sender's text. Null for a field
 * that is not locked, which is signed with the signer's own answer. What the
 * signing page sent for a locked field is never looked at, so nothing a
 * signer posts can change it or leave it empty.
 */
export function answerLockedField(
  field: Parameters<typeof storedPrefill>[0] & { id: string },
  submittedAt: number,
) {
  const { locked, prefill } = storedPrefill(field);

  return locked
    ? {
        checked: null,
        fieldId: field.id,
        imageKey: null,
        inputMethod: null,
        submittedAt,
        value: prefill,
      }
    : null;
}
