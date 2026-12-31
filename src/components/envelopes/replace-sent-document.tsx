"use client";

import { useEffect, useState } from "react";

import { ShellButton } from "@/components/shared/form-shell";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import {
  ChoosePdf,
  REPLACEMENT_FAILED_MESSAGE,
  ReplacementRefusedError,
  sendReplacement,
  storePicture,
  useChosenPdf,
} from "@/components/envelopes/choose-pdf";
import {
  type FieldBox,
  FieldsPreview,
} from "@/components/envelopes/fields-preview";
import {
  describePageProblem,
  type PageSize,
} from "@/lib/document-versions/pages";
import type { ReplacedSentDocument } from "@/lib/document-versions/replace-sent";
import { describePdfPreviewFailure } from "@/lib/pdf-preview-error";
import {
  assertPdfPreviewRenderable,
  loadPdfJsModule,
  PDF_JS_STANDARD_FONT_DATA_URL,
} from "@/lib/pdfjs-client";

/** What the page knows of an envelope whose document can be replaced. */
export type SentDocument = {
  boxes: FieldBox[];
  /** The pages to look at: those with fields, or the first. */
  pages: PageSize[];
  /** Who has been asked to sign, and gets the email. */
  waiting: string[];
};

async function readPageSizes(file: File): Promise<PageSize[]> {
  const pdfjs = await loadPdfJsModule();
  const task = pdfjs.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    standardFontDataUrl: PDF_JS_STANDARD_FONT_DATA_URL,
  });

  try {
    const document = await task.promise;
    const sizes: PageSize[] = [];

    for (let number = 1; number <= document.numPages; number += 1) {
      const { height, width } = (await document.getPage(number)).getViewport({
        scale: 1,
      });

      sizes.push({ heightPt: height, pageNumber: number, widthPt: width });
    }

    return sizes;
  } finally {
    await task.destroy();
  }
}

const listNames = (names: readonly string[]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(names);

function describeOutcome({ notTold, told }: ReplacedSentDocument): string {
  const reached =
    told.length === 0
      ? ""
      : `${listNames(told)} got an email with the reason and a new link. `;

  return notTold.length === 0
    ? reached
    : `${reached}The email to ${listNames(notTold)} could not be sent, and the earlier link no longer works. Send a reminder: everyone who has yet to sign gets a new link and the reason.`;
}

/** The button beside a document that is out for signature, and its dialog. */
export function ReplaceSentDocument({
  directUploadPrefix,
  envelopeId,
  filename,
  sent,
  sha256,
}: {
  directUploadPrefix: string | null;
  envelopeId: string;
  filename: string;
  sent: SentDocument;
  sha256: string;
}) {
  const [open, setOpen] = useState(false);
  const { choose, chosen, clear, previewUrl } = useChosenPdf();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Set while the sender looks at the new PDF with the fields on it.
  const [checkedUrl, setCheckedUrl] = useState<string | null>(null);
  const [replaced, setReplaced] = useState<ReplacedSentDocument | null>(null);
  const names = listNames(sent.waiting);

  useEffect(() => {
    return () => {
      if (checkedUrl) {
        URL.revokeObjectURL(checkedUrl);
      }
    };
  }, [checkedUrl]);

  function close() {
    if (busy) {
      return;
    }

    if (replaced) {
      // The page behind still shows the earlier document.
      window.location.reload();
      return;
    }

    setOpen(false);
    clear();
    setCheckedUrl(null);
    setError(null);
    setReason("");
  }

  async function check() {
    if (!chosen) {
      setError("Choose a PDF first.");
      return;
    }

    if (!reason.trim()) {
      setError("Give a reason for the signers.");
      return;
    }

    setError(null);
    setBusy(true);

    try {
      await assertPdfPreviewRenderable(chosen.file);

      const problem = describePageProblem(
        sent.pages.filter(({ pageNumber }) =>
          sent.boxes.some(({ page }) => page === pageNumber),
        ),
        await readPageSizes(chosen.file),
      );

      if (problem) {
        setError(
          `${problem} Choose another PDF, or void this envelope, copy it to a new draft and replace the document there.`,
        );
      } else {
        setCheckedUrl(URL.createObjectURL(chosen.file));
      }
    } catch (failure) {
      setError(describePdfPreviewFailure(failure));
    } finally {
      setBusy(false);
    }
  }

  async function replace() {
    if (!chosen) {
      return;
    }

    setError(null);
    setBusy(true);

    try {
      const answer = await sendReplacement<ReplacedSentDocument>({
        directUploadPrefix,
        envelopeId,
        file: chosen.file,
        label: { replacement: JSON.stringify({ reason, replaces: sha256 }) },
        route: "document-versions/sent",
      });

      await storePicture(envelopeId, answer.browserCopyName, chosen.thumbnail);
      setReplaced(answer);
    } catch (failure) {
      setError(
        failure instanceof ReplacementRefusedError
          ? failure.message
          : REPLACEMENT_FAILED_MESSAGE,
      );
    } finally {
      setBusy(false);
    }
  }

  const alert = error ? (
    <div className="notice notice-danger" role="alert">
      <p>{error}</p>
    </div>
  ) : null;
  const buttonRow =
    "flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end";
  const description =
    "text-sm leading-6 wrap-anywhere text-(--secondary)" as const;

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
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg sm:p-8"
          showCloseButton={false}
        >
          {replaced ? (
            <div className="space-y-4">
              <DialogHeader className="space-y-3">
                <DialogTitle>Document replaced</DialogTitle>
                <DialogDescription className={description} role="status">
                  The document is now {replaced.filename}.{" "}
                  {describeOutcome(replaced)}
                </DialogDescription>
              </DialogHeader>
              <div className={buttonRow}>
                <ShellButton onClick={close}>Close</ShellButton>
              </div>
            </div>
          ) : checkedUrl ? (
            <div className="space-y-4">
              <DialogHeader className="space-y-3">
                <DialogTitle>Check the new document</DialogTitle>
                <DialogDescription className={description}>
                  {sent.boxes.length > 0
                    ? "The fields stay where they are. Check that each box is still in the right place on the new document."
                    : "This envelope has no fields. Check that this is the right document."}
                </DialogDescription>
              </DialogHeader>
              <FieldsPreview
                boxes={sent.boxes}
                documentUrl={checkedUrl}
                pages={sent.pages}
              />
              {alert}
              <div className={buttonRow}>
                <ShellButton
                  disabled={busy}
                  onClick={() => {
                    setCheckedUrl(null);
                    setError(null);
                  }}
                  variant="secondary"
                >
                  Back
                </ShellButton>
                <ShellButton loading={busy} onClick={() => void replace()}>
                  {busy
                    ? "Replacing..."
                    : sent.waiting.length === 1
                      ? `Replace and email ${names}`
                      : `Replace and email ${String(sent.waiting.length)} people`}
                </ShellButton>
              </div>
            </div>
          ) : (
            <form
              className="space-y-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void check();
              }}
            >
              <DialogHeader className="space-y-3">
                <DialogTitle>Replace document</DialogTitle>
                <DialogDescription className={description}>
                  Nobody has signed yet, so a new PDF can still take the place
                  of {filename}. {names} will get an email with your reason and
                  a new link. The earlier link stops working at once. The fields
                  stay where they are, so each page with a field must be the
                  same size.
                </DialogDescription>
              </DialogHeader>
              <ChoosePdf
                chosen={chosen}
                disabled={busy}
                onChoose={(file) => setError(choose(file))}
                previewUrl={previewUrl}
              />
              <label className="grid gap-2 text-sm">
                <span className="text-[0.8125rem] font-semibold text-(--secondary)">
                  Reason
                </span>
                <Textarea
                  disabled={busy}
                  maxLength={500}
                  onChange={(event) => setReason(event.target.value)}
                  rows={2}
                  value={reason}
                />
                <span className="text-xs leading-5 text-(--tertiary)">
                  Signers read it in the email and on the certificate.
                </span>
              </label>
              {alert}
              <div className={buttonRow}>
                <ShellButton
                  disabled={busy}
                  onClick={close}
                  variant="secondary"
                >
                  Cancel
                </ShellButton>
                <ShellButton
                  disabled={!chosen || !reason.trim()}
                  loading={busy}
                  type="submit"
                >
                  {busy ? "Opening..." : "Next"}
                </ShellButton>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
