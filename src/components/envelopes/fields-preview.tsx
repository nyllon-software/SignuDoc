"use client";

import { useState } from "react";

import { PdfPageCanvas } from "@/components/envelopes/pdf-page-canvas";
import { getSignerPalette } from "@/components/envelopes/signer-palette";
import type { PageSize } from "@/lib/document-versions/pages";

export type FieldBox = {
  height: number;
  id: string;
  label: string | null;
  page: number;
  signerIndex: number;
  signerName: string;
  type: string;
  width: number;
  x: number;
  y: number;
};

const percent = (share: number) => `${String(share * 100)}%`;

function nameOf({ label, type }: FieldBox): string {
  return label?.trim() || `${type.charAt(0).toUpperCase()}${type.slice(1)}`;
}

/**
 * The new PDF with the boxes of the fields where they stay, one page at a
 * time: every page that has a field, or the first when none has.
 */
export function FieldsPreview({
  boxes,
  documentUrl,
  pages,
}: {
  boxes: readonly FieldBox[];
  documentUrl: string;
  pages: readonly PageSize[];
}) {
  const [index, setIndex] = useState(0);
  const page = pages[index];

  if (!page) {
    return null;
  }

  const onPage = boxes.filter((box) => box.page === page.pageNumber);

  return (
    <div className="space-y-3">
      <div
        className="relative mx-auto w-full overflow-hidden rounded-md bg-white ring-1 ring-(--border)"
        data-field-viewport
        style={{
          aspectRatio: `${String(page.widthPt)} / ${String(page.heightPt)}`,
        }}
      >
        <PdfPageCanvas documentUrl={documentUrl} pageNumber={page.pageNumber} />
        <ul aria-label={`Fields on page ${String(page.pageNumber)}`}>
          {onPage.map((box) => {
            const { color, tint } = getSignerPalette(box.signerIndex);

            return (
              <li
                aria-label={`${nameOf(box)}, ${box.signerName}`}
                className="absolute z-2 rounded-[3px] border-2 opacity-80"
                key={box.id}
                style={{
                  backgroundColor: `color-mix(in srgb, ${tint} 45%, transparent)`,
                  borderColor: color,
                  height: percent(box.height),
                  left: percent(box.x),
                  top: percent(box.y),
                  width: percent(box.width),
                }}
                title={`${nameOf(box)}, ${box.signerName}`}
              />
            );
          })}
        </ul>
      </div>
      <div className="flex items-center justify-between gap-3 text-sm text-(--secondary)">
        <button
          className="btn-quiet min-h-11 px-4"
          disabled={index === 0}
          onClick={() => setIndex(index - 1)}
          type="button"
        >
          Back a page
        </button>
        <p aria-live="polite" className="text-center">
          Page {page.pageNumber}
          {pages.length > 1
            ? ` (${String(index + 1)} of ${String(pages.length)} with fields)`
            : ""}
        </p>
        <button
          className="btn-quiet min-h-11 px-4"
          disabled={index === pages.length - 1}
          onClick={() => setIndex(index + 1)}
          type="button"
        >
          Next page
        </button>
      </div>
    </div>
  );
}
