// Whether the fields of a document can stay where they are when another file
// takes its place. A field's place is a share of its page's width and
// height, so on a page of another size it would be somewhere else.

export type PageSize = {
  heightPt: number;
  pageNumber: number;
  widthPt: number;
};

/** Programs round A4 differently: 595.28 points wide, or 595.32, or 595. */
const TOLERANCE_PT = 1;

/** Why the fields cannot stay, or null. For the pages that have fields. */
export function describePageProblem(
  withFields: readonly PageSize[],
  newPages: readonly PageSize[],
): string | null {
  for (const page of withFields) {
    const next = newPages.find(
      ({ pageNumber }) => pageNumber === page.pageNumber,
    );

    if (!next) {
      return `Page ${String(page.pageNumber)} has a field, and the new PDF has only ${String(newPages.length)} ${newPages.length === 1 ? "page" : "pages"}.`;
    }

    if (
      Math.abs(next.widthPt - page.widthPt) > TOLERANCE_PT ||
      Math.abs(next.heightPt - page.heightPt) > TOLERANCE_PT
    ) {
      return `Page ${String(page.pageNumber)} of the new PDF has another size than before, so the fields on it would move.`;
    }
  }

  return null;
}
