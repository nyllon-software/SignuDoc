import { answerCopyRecipientChange } from "@/lib/copy-recipient-request";

type CopyRecipientRouteContext = {
  params: Promise<{ id: string; recipientId: string }>;
};

/** Corrects the name or address of someone who gets a copy. */
export async function PATCH(
  request: Request,
  context: CopyRecipientRouteContext,
) {
  const { id, recipientId } = await context.params;

  return answerCopyRecipientChange(request, id, recipientId);
}

/** Takes someone off the list of who gets a copy. */
export async function DELETE(
  request: Request,
  context: CopyRecipientRouteContext,
) {
  const { id, recipientId } = await context.params;

  return answerCopyRecipientChange(request, id, recipientId);
}
