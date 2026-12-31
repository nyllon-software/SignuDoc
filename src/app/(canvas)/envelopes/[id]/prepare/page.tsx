import { notFound, redirect } from "next/navigation";

import { PrepareLiveShell } from "@/components/envelopes/prepare-live-shell";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import { readBrowserCopyName } from "@/lib/document-versions/versions";
import { getPrepareEnvelopeDataForUser } from "@/lib/envelopes";
import { envelopePrepareTarget } from "@/lib/prepare-target";

type PrepareEnvelopePageProps = {
  params: Promise<{
    id: string;
  }>;
};

export default async function PrepareEnvelopePage({
  params,
}: PrepareEnvelopePageProps) {
  const { id } = await params;
  let record: Awaited<ReturnType<typeof getPrepareEnvelopeDataForUser>> = null;
  let initialState: "error" | undefined;
  // Another one once the PDF was replaced.
  let cacheKey = id;
  const session = await getAuthSession();

  try {
    record = session
      ? await getPrepareEnvelopeDataForUser(session.user.id, id, {
          database: getDb(),
        })
      : null;
    cacheKey = record ? await readBrowserCopyName(id, getDb()) : id;
  } catch {
    initialState = "error";
  }

  if (!initialState) {
    if (!record) {
      notFound();
    }

    if (record.status !== "draft") {
      redirect(`/envelopes/${id}`);
    }

    if (record.signers.length === 0) {
      redirect(`/envelopes/${id}/signers`);
    }
  }

  return (
    <PrepareLiveShell
      initialState={initialState}
      key={id}
      record={record ?? undefined}
      target={{ ...envelopePrepareTarget(id), cacheKey }}
    />
  );
}
