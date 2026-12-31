import { NextResponse } from "next/server";
import { z } from "zod";

import {
  type Actor,
  replaceDraftDocument,
  type SourcePdf,
} from "@/lib/document-versions/replace";
import { reasonSchema } from "@/lib/document-versions/reason";
import { replaceSentDocument } from "@/lib/document-versions/replace-sent";
import { readEarlierVersion } from "@/lib/document-versions/versions";
import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { resolveEnvelopeViewerAccess } from "@/lib/envelope-access";
import { EnvelopeMutationError } from "@/lib/envelopes";
import { logRouteError } from "@/lib/security/logging";
import {
  getClientIpAddress,
  getRequestPathname,
  getRequestUserAgent,
} from "@/lib/security/request";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { DocumentImportError } from "@/lib/services/document-import";
import { PendingUploadError } from "@/lib/services/pending-uploads";
import { readPdfUploadRequest } from "@/lib/services/pdf-upload-request";
import {
  buildContentDisposition,
  createStorageService,
  StorageObjectNotFoundError,
} from "@/lib/services/storage";
import { recordSystemAuditEvent } from "@/lib/services/system-audit";

const noStore = { "cache-control": "private, no-store" };

function refuse(error: string, status: number) {
  return NextResponse.json({ error }, { headers: noStore, status });
}

const RELOAD_MESSAGE = "Reload the page and choose the PDF again.";
const documentHashSchema = z.string().regex(/^[a-f0-9]{64}$/, RELOAD_MESSAGE);

/**
 * Reads a new PDF for an envelope from the request and hands it over, with
 * the text that came with it. For the envelope's sender alone, as editing a
 * draft and correcting a signer are.
 */
async function answerReplacement(
  request: Request,
  label: { key: string; schema: z.ZodType<string> },
  /** A limit of its own, after the one on uploads. */
  isLimited: (userId: string) => Promise<Response | null>,
  replace: (
    sender: Actor & { name: string; userId: string },
    label: string,
    sourcePdf: SourcePdf,
  ) => Promise<unknown>,
): Promise<Response> {
  const session = await requireVerifiedSenderSession(request);

  if (session instanceof Response) {
    return session;
  }

  const { email, id: userId, name } = session.user;
  const ipAddress = getClientIpAddress(request.headers);
  // The limit on new drafts, counted with them: each is one more upload.
  const limited = await applyRateLimit({
    category: "draft_envelope_create",
    key: buildRateLimitKey(["draft-create", userId]),
    limit: 20,
    request,
    userId,
    windowMs: 10 * 60 * 1000,
  });

  const refusal = limited ?? (await isLimited(userId));

  if (refusal) {
    refusal.headers.set("cache-control", noStore["cache-control"]);
    return refusal;
  }

  const upload = await readPdfUploadRequest(request, {
    invalidMessage: "Invalid request to replace a document.",
    labelKey: label.key,
    labelSchema: label.schema,
    userId,
  });

  if (upload instanceof Response) {
    return upload;
  }

  try {
    return NextResponse.json(
      await replace(
        {
          email,
          ipAddress,
          name: typeof name === "string" && name.trim() ? name : email,
          userAgent: getRequestUserAgent(request.headers),
          userId,
        },
        upload.label,
        await upload.readSourcePdf(),
      ),
      { headers: noStore, status: 201 },
    );
  } catch (error) {
    if (
      error instanceof DocumentImportError ||
      error instanceof PendingUploadError
    ) {
      return refuse(error.message, 400);
    }

    if (error instanceof EnvelopeMutationError) {
      return refuse(error.message, error.statusCode);
    }

    logRouteError(error, {
      category: "document_replacement_failure",
      ipAddress,
      message: "Unexpected failure while replacing a document.",
      path: getRequestPathname(request),
      userId,
    });

    // The change may be stored all the same: the connection to the database
    // can be lost right after.
    return refuse(
      "Unable to replace this document. Reload the page to see which one the envelope has, and try again.",
      500,
    );
  } finally {
    await upload.cleanUp();
  }
}

/** Replaces the PDF of a draft. */
export async function answerDocumentReplacement(
  request: Request,
  envelopeId: string,
): Promise<Response> {
  return answerReplacement(
    request,
    { key: "replaces", schema: documentHashSchema },
    () => Promise.resolve(null),
    ({ userId, ...actor }, replaces, sourcePdf) =>
      replaceDraftDocument(userId, envelopeId, { replaces, sourcePdf }, actor),
  );
}

const sentReplacementSchema = z.object({
  reason: reasonSchema,
  replaces: documentHashSchema,
});

function readSentReplacement(label: string) {
  let value: unknown;

  try {
    value = JSON.parse(label);
  } catch {
    // Refused below.
  }

  return sentReplacementSchema.safeParse(value);
}

/**
 * Replaces the PDF of an envelope that is out for signature. The document it
 * replaces and the reason come as one text beside the PDF, in JSON.
 */
export async function answerSentDocumentReplacement(
  request: Request,
  envelopeId: string,
): Promise<Response> {
  return answerReplacement(
    request,
    {
      key: "replacement",
      schema: z.string().superRefine((label, context) => {
        const { error } = readSentReplacement(label);

        if (error) {
          context.addIssue({
            code: "custom",
            message:
              error.issues[0]?.path.length === 0
                ? RELOAD_MESSAGE
                : (error.issues[0]?.message ?? RELOAD_MESSAGE),
          });
        }
      }),
    },
    // Each one emails everyone who has been asked to sign.
    (userId) =>
      applyRateLimit({
        category: "sent_document_replace",
        key: buildRateLimitKey(["sent-document-replace", userId, envelopeId]),
        limit: 10,
        request,
        userId,
        windowMs: 60 * 60 * 1000,
      }),
    ({ userId, ...actor }, label, sourcePdf) =>
      replaceSentDocument(
        userId,
        envelopeId,
        { ...sentReplacementSchema.parse(JSON.parse(label)), sourcePdf },
        actor,
      ),
  );
}

/**
 * Sends one of a document's earlier files to whoever may open the envelope:
 * its sender and, once it is sent, their teammates and administrators. The
 * same rule as for the current file, and the same record of it.
 */
export async function sendEarlierVersion(
  request: Request,
  envelopeId: string,
  version: string,
): Promise<Response> {
  const session = await requireVerifiedSenderSession(request);

  if (session instanceof Response) {
    return session;
  }

  const { email, id: userId } = session.user;

  try {
    const access = await resolveEnvelopeViewerAccess(
      userId,
      envelopeId,
      getDb(),
    );
    const earlier =
      access && /^[1-9]\d{0,5}$/.test(version)
        ? await readEarlierVersion(envelopeId, Number(version), getDb())
        : null;

    if (!access || !earlier) {
      return refuse("This version of the document was not found.", 404);
    }

    const file = await createStorageService().getObject(earlier.pdfKey);

    if (!access.viewerIsOwner) {
      // No record, no file.
      await recordSystemAuditEvent({
        actorEmail: email,
        actorUserId: userId,
        event: "envelope_file_downloaded",
        ipAddress: getClientIpAddress(request.headers),
        metadata: {
          envelopeId,
          file: `original, version ${version}`,
          ownerEmail: access.ownerEmail,
          ownerUserId: access.ownerUserId,
        },
        targetUserId: access.ownerUserId,
        userAgent: request.headers.get("user-agent"),
      });
    }

    return new Response(file.body.slice().buffer as ArrayBuffer, {
      headers: {
        ...noStore,
        "content-disposition": buildContentDisposition(
          earlier.filename,
          "inline",
        ),
        "content-length": String(file.body.length),
        "content-type": "application/pdf",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      return refuse("This version of the document is unavailable.", 404);
    }

    logRouteError(error, {
      category: "document_version_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while loading an earlier document.",
      path: getRequestPathname(request),
      userId,
    });

    return refuse("Unable to load this version of the document.", 500);
  }
}
