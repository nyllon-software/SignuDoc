import { answerDocumentReplacement } from "@/lib/document-versions/requests";

type DocumentVersionsRouteContext = {
  params: Promise<{ id: string }>;
};

/** Replaces the PDF of a draft, and keeps the one it had. */
export async function POST(
  request: Request,
  context: DocumentVersionsRouteContext,
) {
  const { id } = await context.params;

  return answerDocumentReplacement(request, id);
}
