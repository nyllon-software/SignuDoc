import { TemplatesShell } from "@/components/templates/templates-shell";
import { isAdminUser } from "@/lib/auth/admin";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import { listTeamsForUser } from "@/lib/teams";
import { listTemplatesForUser } from "@/lib/templates";

type TemplatesPageProps = {
  // ?saved=<id> after a template set up from a PDF is saved.
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function TemplatesPage({
  searchParams,
}: TemplatesPageProps) {
  const { saved } = await searchParams;
  let templates: Awaited<ReturnType<typeof listTemplatesForUser>> = [];
  let canShare = false;
  let isAdmin = false;
  let initialState: "error" | undefined;

  try {
    const session = await getAuthSession();

    if (session) {
      const [list, teams, admin] = await Promise.all([
        listTemplatesForUser(session.user.id, getDb()),
        listTeamsForUser(session.user.id, getDb()),
        isAdminUser(session.user.id),
      ]);

      templates = list;
      // Sharing reaches the people on one's teams, so it is offered to
      // someone on at least one.
      canShare = teams.length > 0;
      isAdmin = admin;
    }
  } catch {
    initialState = "error";
  }

  return (
    <TemplatesShell
      canShare={canShare}
      initialState={initialState}
      isAdmin={isAdmin}
      savedTemplateId={typeof saved === "string" ? saved : undefined}
      templates={templates}
    />
  );
}
