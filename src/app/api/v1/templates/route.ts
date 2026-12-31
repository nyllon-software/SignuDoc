import { MAX_JSON_BODY_BYTES, readBodyWithin } from "@/lib/api/body";
import { apiError, apiJson, bodyTooLarge } from "@/lib/api/http";
import { handleApi, runIdempotently } from "@/lib/api/route";
import {
  API_TEMPLATE_SAVE_LIMIT,
  apiSaveTemplateSchema,
  getApiTemplate,
  toApiTemplate,
} from "@/lib/api/templates";
import { recordAdminActivity } from "@/lib/services/admin-activity";
import { listTemplatesForUser, saveEnvelopeAsTemplate } from "@/lib/templates";

// The key's saved templates and those its teammates share, with their
// roles in signing order.
export async function GET(request: Request) {
  return handleApi(
    request,
    "read",
    "api_template_list_failure",
    async ({ actor }) => {
      const templates = await listTemplatesForUser(actor.userId);

      return apiJson({
        data: templates.map(toApiTemplate),
        object: "list",
      });
    },
  );
}

// Saves one of the key's administrator's envelopes as a template, as "Save
// as template" does in the web app, and shares it with their teams if asked.
export async function POST(request: Request) {
  return handleApi(
    request,
    "write",
    "api_template_save_failure",
    async (api) => {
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

      const { envelopeId, name, roleNames, shared } =
        apiSaveTemplateSchema.parse(body);

      const readBack = async (templateId: string) => {
        const template = await getApiTemplate(api.actor.userId, templateId);

        return template
          ? { body: template, status: 201 }
          : {
              body: {
                error: { code: "not_found", message: "Template not found." },
              },
              status: 404,
            };
      };

      return runIdempotently(
        api,
        "POST /api/v1/templates",
        raw,
        async (remember) => {
          const saved = await saveEnvelopeAsTemplate(
            api.actor.userId,
            envelopeId,
            { name, roleNames, sharedWithTeams: shared },
          );

          if (shared) {
            await recordAdminActivity({
              event: "template_sharing_changed",
              metadata: {
                apiKeyId: api.actor.apiKeyId,
                shared: true,
                templateId: saved.id,
                templateName: saved.name,
              },
              request,
              user: { email: api.actor.email, id: api.actor.userId },
            });
          }

          await remember(saved.id);
          return readBack(saved.id);
        },
        readBack,
        [API_TEMPLATE_SAVE_LIMIT],
      );
    },
  );
}
