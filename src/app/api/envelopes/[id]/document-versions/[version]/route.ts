import { sendEarlierVersion } from "@/lib/document-versions/requests";

type DocumentVersionRouteContext = {
  params: Promise<{ id: string; version: string }>;
};

/** One of the files an envelope's document was before it was replaced. */
export async function GET(
  request: Request,
  context: DocumentVersionRouteContext,
) {
  const { id, version } = await context.params;

  return sendEarlierVersion(request, id, version);
}
