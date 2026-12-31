import { answerCopyRecipientChange } from "@/lib/copy-recipient-request";

type CopyRecipientsRouteContext = {
  params: Promise<{ id: string }>;
};

/** Adds someone who gets a copy, while the envelope is out for signature. */
export async function POST(
  request: Request,
  context: CopyRecipientsRouteContext,
) {
  const { id } = await context.params;

  return answerCopyRecipientChange(request, id);
}
