import { z } from "zod";

import { type DbExecutor, getDb } from "../db/connection.ts";
import { listTemplatesForUser, type TemplateListItem } from "../templates.ts";
import { refuseNulCharacters } from "./envelopes.ts";

// Templates as the public API sees them: one shape, returned by every
// endpoint that returns a template, and what a request may ask of one.
// Saving, sharing and deleting go through the functions the web app uses,
// so the same rules hold.

export type ApiTemplate = {
  id: string;
  name: string;
  object: "template";
  /** Null for the key's administrator's own template. */
  owner: { email: string } | null;
  /** Its roles, in signing order. */
  roles: string[];
  shared: boolean;
};

export function toApiTemplate(template: TemplateListItem): ApiTemplate {
  return {
    id: template.id,
    name: template.name,
    object: "template",
    owner: template.owner ? { email: template.owner.email } : null,
    roles: template.roleNames,
    shared: template.sharedWithTeams,
  };
}

/** One template, when the key's administrator can see it. */
export async function getApiTemplate(
  userId: string,
  templateId: string,
  database: DbExecutor = getDb(),
): Promise<ApiTemplate | null> {
  const template = (await listTemplatesForUser(userId, database)).find(
    (item) => item.id === templateId,
  );

  return template ? toApiTemplate(template) : null;
}

// The name and the role names are checked by saveEnvelopeAsTemplate, with
// the rules the web app has for them.
export const apiSaveTemplateSchema = z
  .object({
    envelopeId: z.string().trim().min(1),
    name: z.string(),
    roleNames: z.array(z.string()).optional(),
    shared: z.boolean().optional(),
  })
  .superRefine(refuseNulCharacters);

// Anything else in the body is refused rather than ignored, so a caller is
// not told that a change went through when nothing changed.
export const apiTemplateSharingSchema = z.strictObject({
  shared: z.boolean(),
});

/** Saving templates: per key, every 10 minutes, as in the web app. */
export const API_TEMPLATE_SAVE_LIMIT = {
  key: "api-template-save",
  limit: 20,
  refusal: "This key has saved too many templates for now. Wait and try again.",
  windowMs: 10 * 60 * 1000,
};
