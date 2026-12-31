import { MAX_JSON_BODY_BYTES, readBodyWithin } from "@/lib/api/body";
import { apiError, apiJson, bodyTooLarge } from "@/lib/api/http";
import { handleApi } from "@/lib/api/route";
import { apiTemplateSharingSchema, getApiTemplate } from "@/lib/api/templates";
import { recordAdminActivity } from "@/lib/services/admin-activity";
import { deleteTemplate, setTemplateSharing } from "@/lib/templates";

type Context = { params: Promise<{ id: string }> };

// Shares one of the key's administrator's own templates with their teams,
// or stops sharing it.
export async function PATCH(request: Request, context: Context) {
  const { id } = await context.params;

  return handleApi(
    request,
    "write",
    "api_template_share_failure",
    async ({ actor }) => {
      const raw = await readBodyWithin(request, MAX_JSON_BODY_BYTES);

      if (!raw) {
        return bodyTooLarge();
      }

      let body: unknown;

      try {
        body = JSON.parse(new TextDecoder().decode(raw)) as unknown;
      } catch {
        return apiError(400, "invalid_request", "The body is not valid JSON.");
      }

      const { shared } = apiTemplateSharingSchema.parse(body);
      const changed = await setTemplateSharing(actor.userId, id, {
        sharedWithTeams: shared,
      });

      if (changed) {
        await recordAdminActivity({
          event: "template_sharing_changed",
          metadata: {
            apiKeyId: actor.apiKeyId,
            shared: changed.sharedWithTeams,
            templateId: changed.id,
            templateName: changed.name,
          },
          request,
          user: { email: actor.email, id: actor.userId },
        });
      }

      const template = await getApiTemplate(actor.userId, id);

      return template
        ? apiJson(template)
        : apiError(404, "not_found", "Template not found.");
    },
  );
}

// Deletes a template with its document: the key's administrator's own, or
// one that someone else shared, as in the web app. Envelopes already made
// from it keep their own copies.
export async function DELETE(request: Request, context: Context) {
  const { id } = await context.params;

  return handleApi(
    request,
    "write",
    "api_template_delete_failure",
    async ({ actor }) => {
      const deleted = await deleteTemplate(actor.userId, id);

      if (deleted.ownerUserId !== actor.userId) {
        await recordAdminActivity({
          event: "shared_template_deleted",
          metadata: {
            apiKeyId: actor.apiKeyId,
            ownerEmail: deleted.ownerEmail,
            templateId: deleted.id,
            templateName: deleted.name,
          },
          request,
          user: { email: actor.email, id: actor.userId },
        });
      }

      return apiJson({ deleted: true, id, object: "template" });
    },
  );
}
