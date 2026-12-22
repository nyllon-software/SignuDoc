import { templatePdfCacheKey } from "./draft-pdf-cache.ts";

/**
 * Where the field editor saves its fields and where its buttons lead. The
 * same editor places the fields of a draft envelope and of a template.
 */
export type PrepareTarget = {
  /** The step before: who signs. */
  backHref: string;
  /** The link back to that step, when there is nobody to place fields for. */
  backLinkLabel: string;
  /** The key of the PDF in the browser's cache, from the upload step. */
  cacheKey: string;
  /** Takes the whole field list with PUT, as /api/envelopes/{id}/fields. */
  fieldsUrl: string;
  /** Where Next goes once the fields are saved. */
  nextHref: string;
  nextLabel: string;
  stepLabel: string;
};

export function envelopePrepareTarget(envelopeId: string): PrepareTarget {
  const id = encodeURIComponent(envelopeId);

  return {
    backHref: `/envelopes/${id}/signers`,
    backLinkLabel: "Back to recipients",
    cacheKey: envelopeId,
    fieldsUrl: `/api/envelopes/${id}/fields`,
    nextHref: `/envelopes/${id}/review`,
    nextLabel: "Next →",
    stepLabel: "Step 3 of 4",
  };
}

/**
 * A template's fields: the last step of setting one up from a PDF, or of
 * editing one already saved, which starts at its signers.
 */
export function templatePrepareTarget(
  templateId: string,
  { editing = false }: { editing?: boolean } = {},
): PrepareTarget {
  const id = encodeURIComponent(templateId);

  return {
    backHref: editing
      ? `/templates/${id}/roles?edit=1`
      : `/templates/${id}/roles`,
    backLinkLabel: "Back to signers",
    cacheKey: templatePdfCacheKey(templateId),
    fieldsUrl: `/api/templates/${id}/fields`,
    nextHref: "/templates",
    nextLabel: "Save template",
    stepLabel: editing ? "Step 2 of 2" : "Step 3 of 3",
  };
}
