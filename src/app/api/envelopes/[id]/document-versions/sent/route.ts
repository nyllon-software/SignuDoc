import { answerSentDocumentReplacement } from "@/lib/document-versions/requests";

type SentDocumentRouteContext = {
  params: Promise<{ id: string }>;
};

/**
 * Replaces the PDF of an envelope that is out for signature, while nobody
 * has signed it.
 */
export async function POST(
  request: Request,
  context: SentDocumentRouteContext,
) {
  const { id } = await context.params;

  return answerSentDocumentReplacement(request, id);
}
