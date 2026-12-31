import { z } from "zod";

import { toWellFormedText } from "../whole-characters.ts";

const REASON_NEEDED = "Give a reason for the signers.";

/**
 * Why a document that is out for signature is replaced: for the email, the
 * trail and the certificate, so on one line, and without the characters that
 * the database refuses.
 */
export const reasonSchema = z
  .string({ error: REASON_NEEDED })
  .transform((typed) =>
    toWellFormedText(typed)
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim(),
  )
  .pipe(
    z
      .string()
      .min(1, REASON_NEEDED)
      .max(500, "Keep the reason under 500 characters."),
  );
