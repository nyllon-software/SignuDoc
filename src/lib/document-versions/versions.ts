import { type DbExecutor, queryMany, queryOne } from "../db/connection.ts";
import type { StorageService } from "../services/storage/types.ts";
import { browserCopyName } from "./keys.ts";

export type DocumentVersion = {
  filename: string;
  pageCount: number;
  replacedAt: number;
  version: number;
};

/** The files a document had before the one it has now, oldest first. */
export async function listEarlierVersions(
  envelopeId: string,
  database: DbExecutor,
): Promise<DocumentVersion[]> {
  return queryMany<DocumentVersion>(
    database,
    `
      SELECT
        filename,
        page_count AS "pageCount",
        replaced_at AS "replacedAt",
        version
      FROM envelope_document_versions
      WHERE envelope_id = $1
      ORDER BY version
    `,
    [envelopeId],
  );
}

export async function readEarlierVersion(
  envelopeId: string,
  version: number,
  database: DbExecutor,
): Promise<{ filename: string; pdfKey: string } | null> {
  return queryOne<{ filename: string; pdfKey: string }>(
    database,
    `
      SELECT filename, pdf_key AS "pdfKey" FROM envelope_document_versions
      WHERE envelope_id = $1 AND version = $2
    `,
    [envelopeId, version],
  );
}

/** The file a document has now: its name, and what its content adds up to. */
export type CurrentDocument = {
  filename: string;
  pageCount: number;
  sha256: string;
  status: string;
};

export async function readCurrentDocument(
  envelopeId: string,
  database: DbExecutor,
): Promise<CurrentDocument | null> {
  return queryOne<CurrentDocument>(
    database,
    `
      SELECT
        page_count AS "pageCount",
        source_pdf_filename AS filename,
        source_pdf_hash AS sha256,
        status
      FROM envelopes
      WHERE id = $1
    `,
    [envelopeId],
  );
}

/**
 * Whether the envelope has the document it had when it was read. Its row is
 * held from here on, so a replacement comes before this or after all that
 * the transaction does.
 */
export async function stillHasDocument(
  envelope: { id: string; sourcePdfKey: string },
  tx: DbExecutor,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `
      SELECT 1 FROM envelopes
      WHERE id = $1 AND source_pdf_key = $2
      FOR SHARE
    `,
    [envelope.id, envelope.sourcePdfKey],
  );

  return rowCount === 1;
}

/** See browserCopyName. Another one for each document an envelope has had. */
export async function readBrowserCopyName(
  envelopeId: string,
  database: DbExecutor,
): Promise<string> {
  const envelope = await queryOne<{ sourcePdfKey: string }>(
    database,
    `SELECT source_pdf_key AS "sourcePdfKey" FROM envelopes WHERE id = $1`,
    [envelopeId],
  );

  return envelope
    ? browserCopyName(envelopeId, envelope.sourcePdfKey)
    : envelopeId;
}

/**
 * The files of earlier versions, for whatever deletes an envelope: read
 * before its row goes, because these rows go with it.
 */
export async function listEarlierFiles(
  envelopeId: string,
  database: DbExecutor,
): Promise<string[]> {
  const rows = await queryMany<{ pdfKey: string; thumbnailKey: string }>(
    database,
    `
      SELECT pdf_key AS "pdfKey", thumbnail_key AS "thumbnailKey"
      FROM envelope_document_versions
      WHERE envelope_id = $1
    `,
    [envelopeId],
  );

  return rows.flatMap(({ pdfKey, thumbnailKey }) => [pdfKey, thumbnailKey]);
}

/** Deletes files that nothing names any more. A failure is logged. */
export async function deleteFiles(
  keys: readonly string[],
  storageService: StorageService,
): Promise<void> {
  for (const key of keys) {
    await storageService.deleteObject(key).catch((error: unknown) => {
      console.error(`Failed to delete the earlier document ${key}:`, error);
    });
  }
}
