import { z } from "zod";

import { optionalTrimmedString } from "../schemas/common.ts";
import { toWellFormedText } from "../whole-characters.ts";
import { hasControlCharacters, MAX_FIELD_PREFILL_LENGTH } from "./prefill.ts";

const TOO_LONG = `Prefilled text can be at most ${String(MAX_FIELD_PREFILL_LENGTH)} characters`;
const NOT_UNICODE = "Prefilled text must contain valid Unicode text";
const NOT_ONE_LINE = "Prefilled text must be one line, without line breaks";

function isWellFormed(text: string): boolean {
  return toWellFormedText(text) === text;
}

/** A field's prefilled text and its lock. checkPrefill has their rules. */
export const prefillFieldShape = {
  // Text the sender typed into a text field in advance. The signer starts
  // from it, and can change or clear it unless the field is locked.
  prefill: optionalTrimmedString(MAX_FIELD_PREFILL_LENGTH, TOO_LONG),
  // The signer is shown the prefilled text and cannot change it.
  locked: z.boolean().optional(),
};

/** The rules between them, and between them and the kind of field. */
export function checkPrefill(
  field: { locked?: boolean; prefill?: string; type: string },
  ctx: z.RefinementCtx,
): void {
  if (field.prefill !== undefined) {
    const problem =
      field.type !== "text"
        ? "Only text fields can have prefilled text"
        : !isWellFormed(field.prefill)
          ? NOT_UNICODE
          : hasControlCharacters(field.prefill)
            ? NOT_ONE_LINE
            : null;

    if (problem) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: problem,
        path: ["prefill"],
      });
    }
  }

  // `locked: false` says nothing, so it is taken on any field.
  if (
    field.locked === true &&
    (field.type !== "text" || field.prefill === undefined)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Only a text field with prefilled text can be locked",
      path: ["locked"],
    });
  }
}

/** What the signing page is given of one of the signer's own fields. */
export const signingPrefillShape = {
  locked: z.boolean().optional(),
  prefill: optionalTrimmedString(MAX_FIELD_PREFILL_LENGTH),
};

/** What an API caller may give a field. fieldPlacementSchema checks it. */
export const apiPrefillShape = {
  // With prefilled text: the signer cannot change it.
  locked: z.boolean().optional(),
  // Text fields only: what the field holds before the signer opens it.
  prefill: z.string().optional(),
};

/**
 * Prefilled text for one document made from a template, by the label of the
 * template's text fields: { "Company name": "Acme Ltd" }. Every text field
 * with that label gets the text; a label no text field has is refused. Each
 * text has the rules a field's own has, so one that is wrong is refused
 * under its label and not later under the number of some field.
 */
export const templatePrefillSchema = z
  .record(
    z.string(),
    z
      .string()
      .trim()
      .min(1, "Prefilled text cannot be empty")
      .max(MAX_FIELD_PREFILL_LENGTH, TOO_LONG)
      .refine(isWellFormed, NOT_UNICODE)
      .refine((text) => !hasControlCharacters(text), NOT_ONE_LINE),
  )
  .optional();
