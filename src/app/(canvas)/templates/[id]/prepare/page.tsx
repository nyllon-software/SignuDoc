import { notFound } from "next/navigation";

import {
  PrepareLiveShell,
  type PrepareEditorRecord,
} from "@/components/envelopes/prepare-live-shell";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import { templatePrepareTarget } from "@/lib/prepare-target";
import { getTemplateEditorDataForUser } from "@/lib/template-editing";

type PrepareTemplatePageProps = {
  params: Promise<{
    id: string;
  }>;
  // ?edit=1 when an owner edits a template already saved.
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

// The last step of setting up a template from a PDF, or of editing one: the
// same field editor as for a draft, with the template's roles in place of
// people.
export default async function PrepareTemplatePage({
  params,
  searchParams,
}: PrepareTemplatePageProps) {
  const { id } = await params;
  const editing = (await searchParams).edit === "1";
  let record: PrepareEditorRecord | null = null;
  let initialState: "error" | undefined;
  let found = true;

  try {
    const session = await getAuthSession();
    const template = session
      ? await getTemplateEditorDataForUser(session.user.id, id, {
          database: getDb(),
        })
      : null;

    found = template !== null;
    record = template
      ? {
          fields: template.fields,
          fieldsRevision: template.fieldsRevision,
          pages: template.pages,
          pdfUrl: template.pdfUrl,
          signers: template.roles.map((role, index) => ({
            // A role names no one, so it has no address.
            email: "",
            id: role.id,
            name: role.name,
            order: index + 1,
            role: role.kind ?? "signer",
            step: role.step ?? index + 1,
          })),
          title: template.name,
        }
      : null;
  } catch {
    initialState = "error";
  }

  if (!initialState && !found) {
    notFound();
  }

  return (
    <PrepareLiveShell
      initialState={initialState}
      key={id}
      record={record ?? undefined}
      target={templatePrepareTarget(id, { editing })}
    />
  );
}
