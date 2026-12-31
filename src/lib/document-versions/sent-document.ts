import { type DbExecutor, queryMany, queryOne } from "../db/connection.ts";
import type { FieldBox } from "../../components/envelopes/fields-preview.tsx";
import type { PageSize } from "./pages.ts";
import { describeSentObstacle, listPagesWithFields } from "./replace-sent.ts";
import type { SentDocument } from "../../components/envelopes/replace-sent-document.tsx";

/**
 * What the envelope's page needs to offer its sender another document while
 * it is out for signature, or null when it cannot be replaced (any more).
 */
export async function readSentDocument(
  envelopeId: string,
  database: DbExecutor,
): Promise<SentDocument | null> {
  const [envelope, signers] = await Promise.all([
    queryOne<Parameters<typeof describeSentObstacle>[0]>(
      database,
      `
        SELECT
          delivery,
          expires_at AS "expiresAt",
          part11,
          signature_level AS "signatureLevel",
          status
        FROM envelopes
        WHERE id = $1
      `,
      [envelopeId],
    ),
    queryMany<{ id: string; name: string; status: string }>(
      database,
      `
        SELECT id, name, status FROM signers
        WHERE envelope_id = $1 AND role IN ('signer', 'approver')
        ORDER BY sign_order, id
      `,
      [envelopeId],
    ),
  ]);

  if (
    !envelope ||
    describeSentObstacle(envelope, signers, Math.floor(Date.now() / 1000))
  ) {
    return null;
  }

  const [fields, withFields, firstPage] = await Promise.all([
    queryMany<
      Omit<FieldBox, "signerIndex" | "signerName"> & { signerId: string }
    >(
      database,
      `
        SELECT
          id, page, x, y, width, height, type, label,
          signer_id AS "signerId"
        FROM fields
        WHERE envelope_id = $1
        ORDER BY page, y, x, id
      `,
      [envelopeId],
    ),
    listPagesWithFields(envelopeId, database),
    queryMany<PageSize>(
      database,
      `
        SELECT
          page_number AS "pageNumber",
          width_pt AS "widthPt",
          height_pt AS "heightPt"
        FROM envelope_pages
        WHERE envelope_id = $1 AND page_number = 1
      `,
      [envelopeId],
    ),
  ]);

  return {
    boxes: fields.map(({ signerId, ...field }) => {
      const signerIndex = signers.findIndex(({ id }) => id === signerId);

      return {
        ...field,
        signerIndex,
        signerName: signers[signerIndex]?.name ?? "",
      };
    }),
    pages: withFields.length > 0 ? withFields : firstPage,
    waiting: signers
      .filter(({ status }) => status === "notified")
      .map(({ name }) => name),
  };
}
