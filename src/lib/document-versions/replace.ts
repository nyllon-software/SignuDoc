import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  type DbPool,
  getDb,
  queryMany,
  queryOne,
  withTransaction,
} from "../db/connection.ts";
import { EnvelopeMutationError } from "../envelopes.ts";
import { recordAuditEvent } from "../services/audit.ts";
import { importPdfDocument } from "../services/document-import.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { buildEnvelopeThumbnailKey } from "../services/storage-keys.ts";
import {
  browserCopyName,
  DOCUMENT_REPLACED_MESSAGE,
  replacementPdfName,
} from "./keys.ts";

// Replacing the PDF of a draft. Its people, fields and settings stay. Fields
// on pages that the new file does not have go, since nothing could show
// them. The earlier file is kept, for the sender and never for a signer.

export type ReplacedDocument = {
  /** What the browser keeps its copy of the new file under. */
  browserCopyName: string;
  /** Groups of buttons or boxes that lost some of their fields. */
  cutGroups: number;
  filename: string;
  pageCount: number;
  removedFields: number;
  version: number;
};

type DraftDocument = {
  filename: string;
  pageCount: number;
  pdfKey: string;
  sha256: string;
  sizeBytes: number;
  status: string;
};

const NOT_FOUND_MESSAGE = "Envelope not found.";
const NOT_A_DRAFT_MESSAGE =
  "Only the document of a draft can be replaced. Void this envelope, copy it to a new draft and replace it there.";

export async function replaceDraftDocument(
  userId: string,
  envelopeId: string,
  input: {
    /** The SHA-256 of the document the sender was looking at. */
    replaces: string;
    sourcePdf: { body: Uint8Array; contentType: string; filename: string };
  },
  actor: {
    email: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  },
  {
    database = getDb(),
    storageService = createStorageService(),
  }: { database?: DbPool; storageService?: StorageService } = {},
): Promise<ReplacedDocument> {
  const imported = await importPdfDocument(input.sourcePdf);
  const now = Math.floor(Date.now() / 1000);
  const before = await queryOne<{ pdfKey: string }>(
    database,
    `
      SELECT source_pdf_key AS "pdfKey" FROM envelopes
      WHERE id = $1 AND user_id = $2
    `,
    [envelopeId, userId],
  );

  if (!before) {
    throw new EnvelopeMutationError(NOT_FOUND_MESSAGE, 404);
  }

  // The folder that the picture of the current file goes in: an envelope
  // handed to another account keeps its files where they were.
  const folder = path.posix.dirname(
    buildEnvelopeThumbnailKey({
      envelopeId,
      sourcePdfKey: before.pdfKey,
      userId,
    }),
  );
  const pdfKey = path.posix.join(folder, replacementPdfName(randomUUID()));

  await storageService.putObject({
    body: input.sourcePdf.body,
    contentType: "application/pdf",
    key: pdfKey,
  });

  try {
    return await withTransaction(async (tx) => {
      // The row that saving signers or fields, sending and deleting all take
      // first.
      const current = await queryOne<DraftDocument>(
        tx,
        `
          SELECT
            page_count AS "pageCount",
            source_pdf_filename AS filename,
            source_pdf_hash AS sha256,
            source_pdf_key AS "pdfKey",
            source_pdf_size_bytes AS "sizeBytes",
            status
          FROM envelopes
          WHERE id = $1 AND user_id = $2
          FOR NO KEY UPDATE
        `,
        [envelopeId, userId],
      );

      if (!current) {
        throw new EnvelopeMutationError(NOT_FOUND_MESSAGE, 404);
      }

      if (current.status !== "draft") {
        throw new EnvelopeMutationError(NOT_A_DRAFT_MESSAGE, 409);
      }

      if (current.sha256 !== input.replaces) {
        throw new EnvelopeMutationError(DOCUMENT_REPLACED_MESSAGE, 409);
      }

      if (current.sha256 === imported.sourceHash) {
        throw new EnvelopeMutationError(
          "This is the file the envelope already has.",
          400,
        );
      }

      const earlier = await queryOne<{ last: number }>(
        tx,
        `
          SELECT COALESCE(max(version), 0)::int AS last
          FROM envelope_document_versions WHERE envelope_id = $1
        `,
        [envelopeId],
      );
      const version = (earlier?.last ?? 0) + 1;

      await tx.query(
        `
          INSERT INTO envelope_document_versions (
            envelope_id, version, pdf_key, thumbnail_key, filename,
            size_bytes, page_count, sha256, replaced_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `,
        [
          envelopeId,
          version,
          current.pdfKey,
          buildEnvelopeThumbnailKey({
            envelopeId,
            sourcePdfKey: current.pdfKey,
            userId,
          }),
          current.filename,
          current.sizeBytes,
          current.pageCount,
          current.sha256,
          now,
        ],
      );

      const removed = await queryMany<{ groupId: string | null }>(
        tx,
        `
          DELETE FROM fields WHERE envelope_id = $1 AND page > $2
          RETURNING group_id AS "groupId"
        `,
        [envelopeId, imported.pageCount],
      );
      // Buttons and boxes that belong together, of which some are left: the
      // signer would choose from fewer than the sender meant.
      const cutGroups = await tx.query(
        `
          SELECT DISTINCT group_id FROM fields
          WHERE envelope_id = $1 AND group_id = ANY($2)
        `,
        [envelopeId, removed.flatMap(({ groupId }) => groupId ?? [])],
      );

      await tx.query(`DELETE FROM envelope_pages WHERE envelope_id = $1`, [
        envelopeId,
      ]);

      for (const page of imported.pages) {
        await tx.query(
          `
            INSERT INTO envelope_pages (
              id, envelope_id, page_number, width_pt, height_pt
            ) VALUES ($1, $2, $3, $4, $5)
          `,
          [
            randomUUID(),
            envelopeId,
            page.pageNumber,
            page.widthPt,
            page.heightPt,
          ],
        );
      }

      // The revision too: an editor open on the earlier file is told to
      // reload rather than save its fields onto this one.
      await tx.query(
        `
          UPDATE envelopes
          SET
            source_pdf_key = $1,
            source_pdf_filename = $2,
            source_pdf_size_bytes = $3,
            source_pdf_hash = $4,
            page_count = $5,
            updated_at = $6,
            fields_revision = fields_revision + 1
          WHERE id = $7
        `,
        [
          pdfKey,
          imported.filename,
          imported.sizeBytes,
          imported.sourceHash,
          imported.pageCount,
          now,
          envelopeId,
        ],
      );

      const removedFields = removed.length;

      await recordAuditEvent(
        {
          actorEmail: actor.email,
          actorType: "sender",
          createdAt: now,
          envelopeId,
          event: "document_replaced",
          ipAddress: actor.ipAddress ?? null,
          metadata: {
            filename: imported.filename,
            pageCount: imported.pageCount,
            previousFilename: current.filename,
            previousPageCount: current.pageCount,
            previousSha256: current.sha256,
            removedFields,
            sha256: imported.sourceHash,
            version: version + 1,
          },
          userAgent: actor.userAgent ?? null,
        },
        tx,
      );

      return {
        browserCopyName: browserCopyName(envelopeId, pdfKey),
        cutGroups: cutGroups.rowCount ?? 0,
        filename: imported.filename,
        pageCount: imported.pageCount,
        removedFields,
        version: version + 1,
      };
    }, database);
  } catch (error) {
    if (!(await isNamed(envelopeId, pdfKey, database))) {
      await storageService.deleteObject(pdfKey).catch(() => undefined);
    }

    throw error;
  }
}

/**
 * Whether the file belongs to the envelope after all: the connection can be
 * lost after the change was stored and before the answer. Waits for that
 * change to end, and says yes when it cannot tell: a file too many does no
 * harm, a draft without its file cannot be opened.
 */
async function isNamed(
  envelopeId: string,
  pdfKey: string,
  database: DbPool,
): Promise<boolean> {
  try {
    return await withTransaction(async (tx) => {
      await tx.query(`SELECT 1 FROM envelopes WHERE id = $1 FOR SHARE`, [
        envelopeId,
      ]);

      const named = await tx.query(
        `
          SELECT 1 FROM envelopes WHERE id = $1 AND source_pdf_key = $2
          UNION ALL
          SELECT 1 FROM envelope_document_versions
          WHERE envelope_id = $1 AND pdf_key = $2
        `,
        [envelopeId, pdfKey],
      );

      return (named.rowCount ?? 0) > 0;
    }, database);
  } catch {
    return true;
  }
}
