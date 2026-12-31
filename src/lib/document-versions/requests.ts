import { NextResponse } from "next/server";
import { z } from "zod";

import { replaceDraftDocument } from "@/lib/document-versions/replace";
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

/** Replaces the PDF of a draft. For its sender alone, as editing it is. */
export async function answerDocumentReplacement(
  request: Request,
  envelopeId: string,
): Promise<Response> {
  const session = await requireVerifiedSenderSession(request);

  if (session instanceof Response) {
    return session;
  }

  const { email, id: userId } = session.user;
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

  if (limited) {
    return limited;
  }

  const upload = await readPdfUploadRequest(request, {
    invalidMessage: "Invalid request to replace a document.",
    labelKey: "replaces",
    labelSchema: z
      .string()
      .regex(/^[a-f0-9]{64}$/, "Reload the page and choose the PDF again."),
    userId,
  });

  if (upload instanceof Response) {
    return upload;
  }

  try {
    return NextResponse.json(
      await replaceDraftDocument(
        userId,
        envelopeId,
        { replaces: upload.label, sourcePdf: await upload.readSourcePdf() },
        {
          email,
          ipAddress,
          userAgent: getRequestUserAgent(request.headers),
        },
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
      message: "Unexpected failure while replacing a draft's document.",
      path: getRequestPathname(request),
      userId,
    });

    return refuse("Unable to replace this document.", 500);
  } finally {
    await upload.cleanUp();
  }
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
