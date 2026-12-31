import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryMany,
  queryOne,
  withTransaction,
} from "../db/connection.ts";
import { EnvelopeMutationError } from "../envelopes.ts";
import { recordAuditEvent } from "../services/audit.ts";
import {
  type ImportedPdfDocument,
  importPdfDocument,
} from "../services/document-import.ts";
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

// Replacing the PDF of an envelope: what is the same for a draft and for one
// that is out for signature (see replace-sent.ts), and then the draft. The
// earlier file is kept, for the sender and never for a signer.

export type SourcePdf = {
  body: Uint8Array;
  contentType: string;
  filename: string;
};

export type Actor = {
  email: string;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export type NewDocument = {
  /** What the browser keeps its copy of the new file under. */
  browserCopyName: string;
  filename: string;
  pageCount: number;
  version: number;
};

export type ReplacedDocument = NewDocument & {
  /** Groups of buttons or boxes that lost some of their fields. */
  cutGroups: number;
  removedFields: number;
};

/** The envelope as it is now. Its row is held until the change is stored. */
export type HeldEnvelope = {
  delivery: string;
  expiresAt: number | null;
  filename: string;
  pageCount: number;
  part11: boolean;
  pdfKey: string;
  sha256: string;
  signatureLevel: string;
  sizeBytes: number;
  status: string;
  title: string;
};

type Change = {
  held: HeldEnvelope;
  imported: ImportedPdfDocument;
  now: number;
  /**
   * Puts the new file in the place of the one the envelope has. Answers with
   * what goes on record of it, whichever kind of envelope this is.
   */
  putInPlace: () => Promise<{
    document: NewDocument;
    record: Record<string, unknown>;
  }>;
  tx: DbExecutor;
};

const NOT_FOUND_MESSAGE = "Envelope not found.";
const SENT_MEANWHILE_MESSAGE =
  "This envelope is no longer a draft. Reload the page to see what can still be changed.";

/**
 * Stores the new file, then makes the whole change in one transaction, or
 * none of it. `change` decides whether this envelope's document may be
 * replaced and does what else belongs to it.
 */
export async function replaceDocument<Result>(
  {
    database = getDb(),
    envelopeId,
    replaces,
    sourcePdf,
    storageService = createStorageService(),
    userId,
  }: {
    database?: DbPool;
    envelopeId: string;
    /** The SHA-256 of the document the sender was looking at. */
    replaces: string;
    sourcePdf: SourcePdf;
    storageService?: StorageService;
    userId: string;
  },
  change: (change: Change) => Promise<Result>,
): Promise<Result> {
  const imported = await importPdfDocument(sourcePdf);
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
    body: sourcePdf.body,
    contentType: "application/pdf",
    key: pdfKey,
  });

  try {
    return await withTransaction(async (tx) => {
      // The row that saving signers or fields, sending, signing, voiding and
      // deleting all take first.
      const held = await queryOne<HeldEnvelope>(
        tx,
        `
          SELECT
            delivery,
            expires_at AS "expiresAt",
            page_count AS "pageCount",
            part11,
            signature_level AS "signatureLevel",
            source_pdf_filename AS filename,
            source_pdf_hash AS sha256,
            source_pdf_key AS "pdfKey",
            source_pdf_size_bytes AS "sizeBytes",
            status,
            title
          FROM envelopes
          WHERE id = $1 AND user_id = $2
          FOR NO KEY UPDATE
        `,
        [envelopeId, userId],
      );

      if (!held) {
        throw new EnvelopeMutationError(NOT_FOUND_MESSAGE, 404);
      }

      const now = Math.floor(Date.now() / 1000);

      return change({
        held,
        imported,
        now,
        putInPlace: async () => {
          if (held.sha256 !== replaces) {
            throw new EnvelopeMutationError(DOCUMENT_REPLACED_MESSAGE, 409);
          }

          if (held.sha256 === imported.sourceHash) {
            throw new EnvelopeMutationError(
              "This is the file the envelope already has.",
              400,
            );
          }

          return putInPlace(tx, {
            envelopeId,
            held,
            imported,
            now,
            pdfKey,
            userId,
          });
        },
        tx,
      });
    }, database);
  } catch (error) {
    if (!(await isNamed(envelopeId, pdfKey, database))) {
      await storageService.deleteObject(pdfKey).catch(() => undefined);
    }

    throw error;
  }
}

async function putInPlace(
  tx: DbExecutor,
  {
    envelopeId,
    held,
    imported,
    now,
    pdfKey,
    userId,
  }: {
    envelopeId: string;
    held: HeldEnvelope;
    imported: ImportedPdfDocument;
    now: number;
    pdfKey: string;
    userId: string;
  },
): ReturnType<Change["putInPlace"]> {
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
      held.pdfKey,
      buildEnvelopeThumbnailKey({
        envelopeId,
        sourcePdfKey: held.pdfKey,
        userId,
      }),
      held.filename,
      held.sizeBytes,
      held.pageCount,
      held.sha256,
      now,
    ],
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
      [randomUUID(), envelopeId, page.pageNumber, page.widthPt, page.heightPt],
    );
  }

  // The revision too: an editor open on the earlier file is told to reload
  // rather than save its fields onto this one.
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

  return {
    document: {
      browserCopyName: browserCopyName(envelopeId, pdfKey),
      filename: imported.filename,
      pageCount: imported.pageCount,
      version: version + 1,
    },
    record: {
      filename: imported.filename,
      pageCount: imported.pageCount,
      previousFilename: held.filename,
      previousPageCount: held.pageCount,
      previousSha256: held.sha256,
      sha256: imported.sourceHash,
      version: version + 1,
    },
  };
}

/**
 * Whether the file belongs to the envelope after all: the connection can be
 * lost after the change was stored and before the answer. Waits for that
 * change to end, and says yes when it cannot tell: a file too many does no
 * harm, an envelope without its file cannot be opened.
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

/**
 * Replaces the PDF of a draft. Its people, fields and settings stay. Fields
 * on pages that the new file does not have go, since nothing could show
 * them.
 */
export async function replaceDraftDocument(
  userId: string,
  envelopeId: string,
  input: { replaces: string; sourcePdf: SourcePdf },
  actor: Actor,
  options: { database?: DbPool; storageService?: StorageService } = {},
): Promise<ReplacedDocument> {
  return replaceDocument(
    { ...input, ...options, envelopeId, userId },
    async ({ held, imported, now, putInPlace, tx }) => {
      if (held.status !== "draft") {
        throw new EnvelopeMutationError(SENT_MEANWHILE_MESSAGE, 409);
      }

      const { document, record } = await putInPlace();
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
      const removedFields = removed.length;

      await recordAuditEvent(
        {
          actorEmail: actor.email,
          actorType: "sender",
          createdAt: now,
          envelopeId,
          event: "document_replaced",
          ipAddress: actor.ipAddress ?? null,
          metadata: { ...record, removedFields },
          userAgent: actor.userAgent ?? null,
        },
        tx,
      );

      return {
        ...document,
        cutGroups: cutGroups.rowCount ?? 0,
        removedFields,
      };
    },
  );
}
