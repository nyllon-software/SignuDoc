import { NextResponse } from "next/server";
import { ZodError } from "zod";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import {
  addCopyRecipient,
  correctCopyRecipient,
  removeCopyRecipient,
} from "@/lib/copy-recipient-changes";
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

const noStore = { "cache-control": "private, no-store" };

function refuse(error: string, status: number) {
  return NextResponse.json({ error }, { headers: noStore, status });
}

/**
 * Answers a request to add someone who gets a copy, or to correct or remove
 * the one named. For the envelope's sender alone, as correcting a signer is.
 */
export async function answerCopyRecipientChange(
  request: Request,
  envelopeId: string,
  recipientId?: string,
): Promise<Response> {
  const session = await requireVerifiedSenderSession(request);

  if (session instanceof Response) {
    return session;
  }

  const { email, id: userId } = session.user;
  const ipAddress = getClientIpAddress(request.headers);
  const limited = await applyRateLimit({
    category: "copy_recipient_change",
    key: buildRateLimitKey(["copy-recipient-change", userId, envelopeId]),
    limit: 60,
    request,
    userId,
    windowMs: 60 * 60 * 1000,
  });

  if (limited) {
    limited.headers.set("cache-control", "private, no-store");
    return limited;
  }

  const actor = {
    email,
    ipAddress,
    userAgent: getRequestUserAgent(request.headers),
  };

  try {
    if (recipientId !== undefined && request.method === "DELETE") {
      await removeCopyRecipient(userId, envelopeId, recipientId, actor);

      return NextResponse.json({ id: recipientId }, { headers: noStore });
    }

    const body = (await request.json().catch(() => null)) as unknown;

    return NextResponse.json(
      recipientId === undefined
        ? await addCopyRecipient(userId, envelopeId, body, actor)
        : await correctCopyRecipient(
            userId,
            envelopeId,
            recipientId,
            body,
            actor,
          ),
      { headers: noStore, status: recipientId === undefined ? 201 : 200 },
    );
  } catch (error) {
    if (error instanceof ZodError) {
      return refuse(
        error.issues[0]?.path[0] === "name"
          ? "Enter their name, up to 120 characters."
          : "Enter a valid email address.",
        400,
      );
    }

    if (error instanceof EnvelopeMutationError) {
      return refuse(error.message, error.statusCode);
    }

    logRouteError(error, {
      category: "copy_recipient_change_failure",
      ipAddress,
      message: "Unexpected failure while changing who gets a copy.",
      path: getRequestPathname(request),
      userId,
    });

    return refuse("Unable to change who gets a copy.", 500);
  }
}
