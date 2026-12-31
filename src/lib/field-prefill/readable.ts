import type { FieldRecord } from "../schemas/field.ts";
import { findTypedValueTooLongForField } from "../services/pdf-finalize.ts";
import { describePrefilledField } from "./prefill.ts";

/**
 * A prefilled text too long to be read in its box on the finished document,
 * in words for the sender, or null. It is checked the way a signer's typed
 * answer is when they finish. A signer cannot change the text of a locked
 * field, and one who can change it did not write it, so the sender fixes it
 * before sending instead.
 */
export async function findUnreadablePrefill(
  signers: ReadonlyArray<{ id: string; name: string }>,
  fields: ReadonlyArray<
    Pick<
      FieldRecord,
      | "height"
      | "label"
      | "page"
      | "prefill"
      | "signerId"
      | "type"
      | "width"
      | "x"
      | "y"
    >
  >,
  pages: Parameters<typeof findTypedValueTooLongForField>[1],
): Promise<string | null> {
  const prefilled = fields.flatMap((field) =>
    field.type === "text" && field.prefill
      ? [{ field, value: field.prefill }]
      : [],
  );

  // All of them at once first, which is all there is to do when they fit.
  if (!(await findTypedValueTooLongForField(prefilled, pages))) {
    return null;
  }

  for (const entry of prefilled) {
    const tooLong = await findTypedValueTooLongForField([entry], pages);

    if (tooLong) {
      const signerName =
        signers.find((signer) => signer.id === entry.field.signerId)?.name ??
        "a signer";

      return `${describePrefilledField(entry.field)} for ${signerName} on page ${String(tooLong.page)} is too long to fit in its box at a readable size. Make the box bigger, or shorten the text to ${String(tooLong.maxCharacters)} characters or fewer.`;
    }
  }

  return null;
}
