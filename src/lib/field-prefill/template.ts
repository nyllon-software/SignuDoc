import { fieldPlacementListSchema } from "../schemas/field.ts";
import type { TemplateRole } from "../schemas/template.ts";
import {
  DocumentImportError,
  importPdfDocument,
} from "../services/document-import.ts";
import {
  createStorageService,
  StorageObjectNotFoundError,
  type StorageService,
} from "../services/storage.ts";
import { TemplateError, UNUSABLE_TEMPLATE_MESSAGE } from "../templates.ts";
import { applyPrefillByLabel } from "./prefill.ts";
import { findUnreadablePrefill } from "./readable.ts";

/**
 * A template's fields with this document's texts filled in, by the label of
 * its text fields. A label that no text field has is refused, before
 * anything is made, so a wrong one leaves nothing behind.
 */
export function fillTemplateFields<
  Field extends Parameters<typeof applyPrefillByLabel>[0][number],
>(
  fields: readonly Field[],
  prefill: Record<string, string> | undefined,
): Field[] {
  const filled = applyPrefillByLabel(fields, prefill ?? {});

  if (filled.unknownLabels.length > 0) {
    const labels = filled.unknownLabels.map((label) => `"${label}"`).join(", ");

    throw new TemplateError(
      filled.unknownLabels.length === 1
        ? `No text field in this template has the label ${labels}.`
        : `These labels are not on any text field in this template: ${labels}.`,
      400,
    );
  }

  return filled.fields as Field[];
}

/**
 * Whether any prefilled text on the template is too long to be read in its
 * box on the template's PDF, in words for the sender, or null. Mirrors
 * sendDraftEnvelope, like describeTemplateDropdownProblem.
 */
export async function describeTemplatePrefillProblem(
  roles: readonly TemplateRole[],
  fields: unknown,
  sourcePdf: { filename: string; key: string },
  storageService?: StorageService,
): Promise<string | null> {
  const parsed = fieldPlacementListSchema.safeParse(fields);

  if (!parsed.success) {
    return UNUSABLE_TEMPLATE_MESSAGE;
  }

  if (!parsed.data.some((field) => field.type === "text" && field.prefill)) {
    return null;
  }

  try {
    const { body } = await (storageService ?? createStorageService()).getObject(
      sourcePdf.key,
    );
    const { pages } = await importPdfDocument({
      body,
      contentType: "application/pdf",
      filename: sourcePdf.filename,
    });

    return await findUnreadablePrefill(roles, parsed.data, pages);
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
    }

    if (error instanceof DocumentImportError) {
      throw new TemplateError(error.message, 400);
    }

    throw error;
  }
}
