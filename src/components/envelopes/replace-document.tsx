"use client";

import { useState } from "react";

import { ShellButton } from "@/components/shared/form-shell";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ChoosePdf,
  REPLACEMENT_FAILED_MESSAGE,
  ReplacementRefusedError,
  sendReplacement,
  storePicture,
  useChosenPdf,
} from "@/components/envelopes/choose-pdf";
import type { ReplacedDocument } from "@/lib/document-versions/replace";
import { cacheDraftPdfBlob } from "@/lib/draft-pdf-cache";
import { describePdfPreviewFailure } from "@/lib/pdf-preview-error";
import { assertPdfPreviewRenderable } from "@/lib/pdfjs-client";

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
  const { choose, chosen, clear, previewUrl } = useChosenPdf();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [replaced, setReplaced] = useState<ReplacedDocument | null>(null);
  const prepareUrl = `/envelopes/${encodeURIComponent(envelopeId)}/prepare`;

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
    clear();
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

      const answer = await sendReplacement<ReplacedDocument>({
        directUploadPrefix,
        envelopeId,
        file: chosen.file,
        label: { replaces: sha256 },
        route: "document-versions",
      });

      // The field editor draws from this copy, the dashboard from the
      // picture. Both are made again from the stored file if this is lost.
      // Under the envelope's own name too: the version before this one looks
      // there, and would draw the earlier file after a rollback.
      for (const name of [answer.browserCopyName, envelopeId]) {
        await cacheDraftPdfBlob(name, chosen.file).catch(() => undefined);
      }

      await storePicture(envelopeId, answer.browserCopyName, chosen.thumbnail);
      setReplaced(answer);
    } catch (failure) {
      setError(
        failure instanceof ReplacementRefusedError
          ? failure.message
          : REPLACEMENT_FAILED_MESSAGE,
      );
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
              <ChoosePdf
                chosen={chosen}
                disabled={saving}
                onChoose={(file) => setError(choose(file))}
                previewUrl={previewUrl}
              />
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
