"use client";

import { UploadIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ShellButton } from "@/components/shared/form-shell";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ReplacedDocument } from "@/lib/document-versions/replace";
import { cacheDraftPdfBlob } from "@/lib/draft-pdf-cache";
import { describePdfPreviewFailure } from "@/lib/pdf-preview-error";
import {
  buildEnvelopeThumbnailUrl,
  renderPdfThumbnail,
} from "@/lib/pdf-thumbnail";
import { assertPdfPreviewRenderable } from "@/lib/pdfjs-client";

const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024;
const FAILED_MESSAGE = "Unable to replace this document. Try again.";

type Chosen = { file: File; thumbnail: Promise<Blob | null> };

async function sendReplacement({
  directUploadPrefix,
  envelopeId,
  file,
  sha256,
}: {
  directUploadPrefix: string | null;
  envelopeId: string;
  file: File;
  sha256: string;
}): Promise<Response> {
  const url = `/api/envelopes/${encodeURIComponent(envelopeId)}/document-versions`;

  if (!directUploadPrefix) {
    const form = new FormData();

    form.append("file", file);
    form.append("replaces", sha256);

    return fetch(url, { body: form, method: "POST" });
  }

  // As for a new envelope: straight to storage, then the app is told where.
  const { uploadPresigned } = await import("@vercel/blob/client");
  const uploadKey = `${directUploadPrefix}${crypto.randomUUID()}.pdf`;

  await uploadPresigned(uploadKey, file, {
    access: "private",
    contentType: "application/pdf",
    handleUploadUrl: "/api/uploads",
  });

  return fetch(url, {
    body: JSON.stringify({ filename: file.name, replaces: sha256, uploadKey }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
}

function describeRemovedFields({
  cutGroups,
  removedFields,
}: ReplacedDocument): string {
  if (removedFields === 0) {
    return "Every field was kept where it was.";
  }

  const removed =
    removedFields === 1
      ? "1 field was on a page that the new document does not have, so it was removed."
      : `${String(removedFields)} fields were on pages that the new document does not have, so they were removed.`;

  return cutGroups === 0
    ? removed
    : `${removed} Some of them belonged to a group of choices, which now has fewer.`;
}

/** Keeps the picture of the new document. Drawn again if this is lost. */
async function storePicture(
  envelopeId: string,
  document: string,
  picture: Blob,
): Promise<void> {
  await fetch(
    `${buildEnvelopeThumbnailUrl(envelopeId)}?document=${encodeURIComponent(document)}`,
    { body: picture, headers: { "content-type": "image/jpeg" }, method: "PUT" },
  ).catch(() => undefined);
}

/** The button beside a draft's document, and the dialog it opens. */
export function ReplaceDocument({
  directUploadPrefix,
  envelopeId,
  filename,
  sha256,
}: {
  directUploadPrefix: string | null;
  envelopeId: string;
  filename: string;
  sha256: string;
}) {
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [replaced, setReplaced] = useState<ReplacedDocument | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // The latest choice, for the picture of one that is drawn after another
  // was chosen.
  const chosenRef = useRef<Chosen | null>(null);
  const prepareUrl = `/envelopes/${encodeURIComponent(envelopeId)}/prepare`;

  useEffect(() => {
    return () => {
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  function clearChoice() {
    chosenRef.current = null;
    setChosen(null);
    setPreviewUrl(null);
  }

  function choose(file: File | undefined) {
    if (!file) {
      return;
    }

    setError(null);
    clearChoice();

    if (!file.name.toLowerCase().endsWith(".pdf")) {
      setError("Only PDF files are supported. Please choose a valid PDF.");
    } else if (file.size > MAX_FILE_SIZE_BYTES) {
      setError("This file exceeds the 20 MB limit.");
    } else {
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
    }
  }

  function close() {
    if (saving) {
      return;
    }

    if (replaced) {
      // The page behind still shows the earlier document.
      window.location.reload();
      return;
    }

    setOpen(false);
    clearChoice();
    setError(null);
  }

  async function replace() {
    if (!chosen) {
      setError("Choose a PDF first.");
      return;
    }

    setError(null);
    setSaving(true);

    try {
      try {
        await assertPdfPreviewRenderable(chosen.file);
      } catch (failure) {
        setError(describePdfPreviewFailure(failure));
        return;
      }

      const response = await sendReplacement({
        directUploadPrefix,
        envelopeId,
        file: chosen.file,
        sha256,
      });
      const payload = (await response.json().catch(() => null)) as
        (ReplacedDocument & { error?: string }) | null;

      if (!response.ok || !payload) {
        setError(payload?.error ?? FAILED_MESSAGE);
        return;
      }

      // The field editor draws from this copy, the dashboard from the
      // picture. Both are made again from the stored file if this is lost.
      // Under the envelope's own name too: the version before this one looks
      // there, and would draw the earlier file after a rollback.
      for (const name of [payload.browserCopyName, envelopeId]) {
        await cacheDraftPdfBlob(name, chosen.file).catch(() => undefined);
      }

      const thumbnail = await chosen.thumbnail;

      if (thumbnail) {
        await storePicture(envelopeId, payload.browserCopyName, thumbnail);
      }

      setReplaced(payload);
    } catch {
      setError(FAILED_MESSAGE);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button
        className="btn-quiet min-h-11 shrink-0 px-4"
        onClick={() => setOpen(true)}
        type="button"
      >
        Replace document
      </button>
      <Dialog
        onOpenChange={(next) => {
          if (!next) {
            close();
          }
        }}
        open={open}
      >
        <DialogContent className="max-w-md sm:p-8" showCloseButton={false}>
          {replaced ? (
            <div className="space-y-4">
              <DialogHeader className="space-y-3">
                <DialogTitle>Document replaced</DialogTitle>
                <DialogDescription
                  className="text-sm leading-6 wrap-anywhere text-(--secondary)"
                  role="status"
                >
                  The document is now {replaced.filename}.{" "}
                  {describeRemovedFields(replaced)} The text of the new document
                  may sit differently, so check every field before you send it.
                </DialogDescription>
              </DialogHeader>
              <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
                <ShellButton onClick={close} variant="secondary">
                  Close
                </ShellButton>
                <ShellButton href={prepareUrl}>Check the fields</ShellButton>
              </div>
            </div>
          ) : (
            <form
              className="space-y-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void replace();
              }}
            >
              <DialogHeader className="space-y-3">
                <DialogTitle>Replace document</DialogTitle>
                <DialogDescription className="text-sm leading-6 wrap-anywhere text-(--secondary)">
                  The new PDF takes the place of {filename}. Signers, fields and
                  settings stay. Fields on pages that the new PDF does not have
                  are removed. The earlier PDF is kept with this envelope.
                  Signers never see it, but once you send the envelope, whoever
                  else can open it can open that PDF too.
                </DialogDescription>
              </DialogHeader>
              <input
                accept=".pdf,application/pdf"
                aria-label="New PDF"
                className="sr-only"
                disabled={saving}
                onChange={(event) => {
                  choose(event.target.files?.[0]);
                  event.target.value = "";
                }}
                ref={inputRef}
                tabIndex={-1}
                type="file"
              />
              <button
                className="flex min-h-14 w-full items-center gap-4 rounded-2xl border-2 border-dashed border-(--border-strong) px-4 py-3 text-left text-sm outline-none transition hover:border-(--accent) focus-visible:ring-3 focus-visible:ring-ring/50"
                disabled={saving}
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
                  {chosen ? (
                    <>
                      <span className="block font-bold text-(--fg)">
                        {chosen.file.name}
                      </span>
                      <span className="text-(--secondary)">
                        Choose another PDF
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="block font-bold text-(--fg)">
                        Choose a PDF
                      </span>
                      <span className="text-(--secondary)">20 MB max</span>
                    </>
                  )}
                </span>
              </button>
              {error ? (
                <div className="notice notice-danger" role="alert">
                  <p>{error}</p>
                </div>
              ) : null}
              <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
                <ShellButton
                  disabled={saving}
                  onClick={close}
                  variant="secondary"
                >
                  Cancel
                </ShellButton>
                <ShellButton disabled={!chosen} loading={saving} type="submit">
                  {saving ? "Replacing..." : "Replace"}
                </ShellButton>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
