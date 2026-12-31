import path from "node:path";

// Where a document's later files are stored. The first is original.pdf. One
// that replaces it sits beside it under a name of its own, so the earlier one stays as it was, and so do the pictures and
// copies that browsers made of it.

export const DOCUMENT_REPLACED_MESSAGE =
  "This envelope's document was replaced in the meantime. Reload the page to see the one it has now.";

const REPLACED_NAME = /^original-([0-9a-f-]{36})\.pdf$/;

/** What tells a later file from the first one, or null for the first. */
function documentTag(sourcePdfKey: string): string | null {
  return REPLACED_NAME.exec(path.posix.basename(sourcePdfKey))?.[1] ?? null;
}

export function replacementPdfName(id: string): string {
  return `original-${id}.pdf`;
}

/** The dashboard's picture of a file's first page, next to that file. */
export function thumbnailNameFor(sourcePdfKey: string): string {
  const tag = documentTag(sourcePdfKey);

  return tag ? `thumbnail-${tag}.jpg` : "thumbnail.jpg";
}

/**
 * The name browsers keep their copy of an envelope's document or picture
 * under. Another one once the document was replaced, so that nobody is shown
 * the earlier file.
 */
export function browserCopyName(
  envelopeId: string,
  sourcePdfKey: string,
): string {
  const tag = documentTag(sourcePdfKey);

  return tag ? `${envelopeId}-${tag}` : envelopeId;
}
