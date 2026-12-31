"use client";

import { UploadIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  buildEnvelopeThumbnailUrl,
  renderPdfThumbnail,
} from "@/lib/pdf-thumbnail";

// Choosing the PDF that takes another's place, and sending it. For a draft
// and for an envelope that is out for signature.

const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024;

export const REPLACEMENT_FAILED_MESSAGE =
  "Unable to replace this document. Reload the page to see which one the envelope has, and try again.";

export type ChosenPdf = { file: File; thumbnail: Promise<Blob | null> };

/** The PDF chosen last, with a picture of its first page once it is drawn. */
export function useChosenPdf() {
  const [chosen, setChosen] = useState<ChosenPdf | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  // The latest choice, for the picture of one that is drawn after another
  // was chosen.
  const chosenRef = useRef<ChosenPdf | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  function clear() {
    chosenRef.current = null;
    setChosen(null);
    setPreviewUrl(null);
  }

  /** Takes the file, or says why not. */
  function choose(file: File): string | null {
    clear();

    if (!file.name.toLowerCase().endsWith(".pdf")) {
      return "Only PDF files are supported. Please choose a valid PDF.";
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      return "This file exceeds the 20 MB limit.";
    }

    const choice = {
      file,
      thumbnail: file
        .arrayBuffer()
        .then((buffer) => renderPdfThumbnail(new Uint8Array(buffer)))
        .catch(() => null),
    };

    chosenRef.current = choice;
    setChosen(choice);
    void choice.thumbnail.then((blob) => {
      if (blob && chosenRef.current === choice) {
        setPreviewUrl(URL.createObjectURL(blob));
      }
    });

    return null;
  }

  return { choose, chosen, clear, previewUrl };
}

export function ChoosePdf({
  chosen,
  disabled,
  onChoose,
  previewUrl,
}: {
  chosen: ChosenPdf | null;
  disabled: boolean;
  onChoose: (file: File) => void;
  previewUrl: string | null;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <>
      <input
        accept=".pdf,application/pdf"
        aria-label="New PDF"
        className="sr-only"
        disabled={disabled}
        onChange={(event) => {
          const file = event.target.files?.[0];

          event.target.value = "";

          if (file) {
            onChoose(file);
          }
        }}
        ref={inputRef}
        tabIndex={-1}
        type="file"
      />
      <button
        className="flex min-h-14 w-full items-center gap-4 rounded-2xl border-2 border-dashed border-(--border-strong) px-4 py-3 text-left text-sm outline-none transition hover:border-(--accent) focus-visible:ring-3 focus-visible:ring-ring/50"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        type="button"
      >
        {previewUrl ? (
          // A blob: URL drawn in this browser from the chosen file.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            alt=""
            className="max-h-16 max-w-14 rounded bg-white ring-1 ring-(--border)"
            src={previewUrl}
          />
        ) : (
          <UploadIcon
            aria-hidden="true"
            className="size-5 shrink-0 text-(--accent)"
          />
        )}
        <span className="min-w-0 wrap-anywhere">
          <span className="block font-bold text-(--fg)">
            {chosen ? chosen.file.name : "Choose a PDF"}
          </span>
          <span className="text-(--secondary)">
            {chosen ? "Choose another PDF" : "20 MB max"}
          </span>
        </span>
      </button>
    </>
  );
}

/** Sends the PDF to one of the two routes, with the text that goes with it. */
export async function sendReplacement<Answer>({
  directUploadPrefix,
  envelopeId,
  file,
  label,
  route,
}: {
  directUploadPrefix: string | null;
  envelopeId: string;
  file: File;
  label: Record<string, string>;
  route: "document-versions" | "document-versions/sent";
}): Promise<Answer> {
  const url = `/api/envelopes/${encodeURIComponent(envelopeId)}/${route}`;
  let response: Response;

  if (directUploadPrefix) {
    // As for a new envelope: straight to storage, then the app is told where.
    const { uploadPresigned } = await import("@vercel/blob/client");
    const uploadKey = `${directUploadPrefix}${crypto.randomUUID()}.pdf`;

    await uploadPresigned(uploadKey, file, {
      access: "private",
      contentType: "application/pdf",
      handleUploadUrl: "/api/uploads",
    });

    response = await fetch(url, {
      body: JSON.stringify({ ...label, filename: file.name, uploadKey }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
  } else {
    const form = new FormData();

    form.append("file", file);

    for (const [name, value] of Object.entries(label)) {
      form.append(name, value);
    }

    response = await fetch(url, { body: form, method: "POST" });
  }

  const payload = (await response.json().catch(() => null)) as
    (Answer & { error?: string }) | null;

  if (!response.ok || !payload) {
    throw new ReplacementRefusedError(
      payload?.error ?? REPLACEMENT_FAILED_MESSAGE,
    );
  }

  return payload;
}

/** Said by the site, in words for the sender. */
export class ReplacementRefusedError extends Error {}

/** Keeps the picture of the new document. Drawn again if this is lost. */
export async function storePicture(
  envelopeId: string,
  document: string,
  thumbnail: ChosenPdf["thumbnail"],
): Promise<void> {
  const picture = await thumbnail;

  if (picture) {
    await fetch(
      `${buildEnvelopeThumbnailUrl(envelopeId)}?document=${encodeURIComponent(document)}`,
      {
        body: picture,
        headers: { "content-type": "image/jpeg" },
        method: "PUT",
      },
    ).catch(() => undefined);
  }
}
