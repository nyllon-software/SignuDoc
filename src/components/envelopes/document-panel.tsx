import { ReplaceDocument } from "@/components/envelopes/replace-document";
import { ReplaceSentDocument } from "@/components/envelopes/replace-sent-document";
import { readSentDocument } from "@/lib/document-versions/sent-document";
import {
  listEarlierVersions,
  readCurrentDocument,
} from "@/lib/document-versions/versions";
import { LocalTime } from "@/components/shared/local-time";
import { getDb } from "@/lib/db/connection";
import { supportsDirectUploads } from "@/lib/services/storage";
import { buildPendingUploadPrefix } from "@/lib/services/storage-keys";

const pages = (count: number) =>
  `${String(count)} ${count === 1 ? "page" : "pages"}`;

/**
 * On the envelope's page: the file it has, with a way for its sender to
 * replace it while that can be done, and the ones it had before. The page has
 * checked that the viewer may open the envelope. Nothing is shown when there
 * is nothing to do and never was another file.
 */
export async function DocumentPanel({
  envelopeId,
  senderUserId,
}: {
  envelopeId: string;
  /** The envelope's sender when they are the one looking, otherwise null. */
  senderUserId: string | null;
}) {
  const database = getDb();
  const [current, earlier] = await Promise.all([
    readCurrentDocument(envelopeId, database),
    listEarlierVersions(envelopeId, database),
  ]);

  if (!current) {
    return null;
  }

  const sent =
    senderUserId !== null && current.status === "sent"
      ? await readSentDocument(envelopeId, database)
      : null;
  const replacement =
    senderUserId !== null && (sent || current.status === "draft")
      ? {
          directUploadPrefix: supportsDirectUploads()
            ? buildPendingUploadPrefix(senderUserId)
            : null,
          envelopeId,
          filename: current.filename,
          sha256: current.sha256,
        }
      : null;

  if (!replacement && earlier.length === 0) {
    return null;
  }

  return (
    <div className="well mt-3 px-5 py-3.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="min-w-0 text-sm leading-6 wrap-anywhere text-(--secondary)">
          Document:{" "}
          <span className="font-semibold text-(--fg)">{current.filename}</span>,{" "}
          {pages(current.pageCount)}
        </p>
        {replacement === null ? null : sent ? (
          <ReplaceSentDocument {...replacement} sent={sent} />
        ) : (
          <ReplaceDocument {...replacement} />
        )}
      </div>
      {earlier.length > 0 ? (
        <div className="mt-3 border-t border-(--border) pt-3">
          <h2 className="text-sm font-semibold text-(--fg)">
            Earlier versions
          </h2>
          <p className="text-sm leading-6 text-(--secondary)">
            Kept with this envelope, for whoever can open it here. Signers
            cannot open them.
          </p>
          <ul className="mt-1">
            {earlier.map((version) => (
              <li
                className="flex flex-wrap items-center justify-between gap-x-4 text-sm leading-6 text-(--secondary)"
                key={version.version}
              >
                <span className="min-w-0 wrap-anywhere">
                  {version.version}. {version.filename},{" "}
                  {pages(version.pageCount)}, replaced{" "}
                  <LocalTime timestamp={version.replacedAt} />
                </span>
                <a
                  aria-label={`View version ${String(version.version)}, ${version.filename} (opens in a new tab)`}
                  className="inline-flex min-h-11 items-center font-semibold text-(--accent-ink) underline underline-offset-4"
                  href={`/api/envelopes/${encodeURIComponent(envelopeId)}/document-versions/${String(version.version)}`}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  View
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
