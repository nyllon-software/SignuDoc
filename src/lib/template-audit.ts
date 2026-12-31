import { type DbExecutor, queryMany, queryOne } from "./db/connection.ts";
import type { FieldPlacement } from "./schemas/field.ts";
import type { TemplateRole } from "./schemas/template.ts";
import { getClientIpAddress, getRequestUserAgent } from "./security/request.ts";
import { recordSystemAuditEvent } from "./services/system-audit.ts";
import type { RecordedTemplateSigner } from "./template-audit-events.ts";
import { canonicalJson } from "./utils/canonical-json.ts";

// What happens to a shared template, for the site audit trail: its signers
// or fields changed, and where it went when its owner's account was closed.
// Others send from a shared template, so a change of it changes what they
// send. A private one stays out of the trail, as a draft does:
// administrators do not see those.

/** A template as it was, and what was just saved over it. */
type TemplateChange = {
  fields: readonly FieldPlacement[];
  /** Left out when only the fields were saved. */
  roles?: readonly TemplateRole[];
  was: {
    fields: unknown;
    id: string;
    name: string;
    roles: unknown;
    sharedWithTeams: boolean;
  };
};

export type OnTemplateChange = (
  change: TemplateChange,
  tx: DbExecutor,
) => Promise<void>;

/**
 * The editor saves as its user goes, twice a second. Within this time, a
 * record that would say again exactly what the template's latest one says,
 * of the same person, is left out: "fields changed", after "fields changed".
 */
export const REPEATED_RECORD_SECONDS = 10 * 60;

function readRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (row): row is Record<string, unknown> =>
          typeof row === "object" && row !== null,
      )
    : [];
}

/** The signers and approvers of a template, as the trail keeps them. */
function outlineSigners(roles: unknown): RecordedTemplateSigner[] {
  return readRows(roles).map(({ id, kind, name, step }, index) => ({
    id: String(id),
    kind: typeof kind === "string" ? kind : "signer",
    name: String(name),
    // One saved before steps existed signs one after the other.
    step: typeof step === "number" ? step : index + 1,
  }));
}

/** The value as it comes back from the database, to compare with one that did. */
function outline(value: unknown): string {
  return canonicalJson(JSON.parse(JSON.stringify(value ?? null)));
}

/** The fields without their ids: the editor's first save gives them some. */
function outlineFields(fields: unknown): string {
  return outline(
    readRows(fields).map((field) => ({
      ...field,
      envelopeId: undefined,
      id: undefined,
    })),
  );
}

/**
 * Records a change of a shared template's signers or fields, in the
 * transaction that makes it: one is never changed without its record.
 */
export function templateChangeRecorder(
  { request, user }: { request: Request; user: { email: string; id: string } },
  now: () => number = Date.now,
): OnTemplateChange {
  return async ({ fields, roles, was }, tx) => {
    if (!was.sharedWithTeams) {
      return;
    }

    const signers = roles ? outlineSigners(roles) : null;
    const previousSigners = outlineSigners(was.roles);

    if (
      signers
        ? outline(signers) === outline(previousSigners)
        : outlineFields(fields) === outlineFields(was.fields)
    ) {
      return;
    }

    const metadata = {
      templateId: was.id,
      templateName: was.name,
      ...(signers
        ? {
            // The fields of a signer who is gone, or approves from now on.
            fieldsRemoved: readRows(was.fields).length - fields.length,
            previousSigners,
            signers,
            what: "signers",
          }
        : { what: "fields" }),
    };
    const latest = await queryOne<{
      actorUserId: string | null;
      metadata: unknown;
    }>(
      tx,
      `
        SELECT actor_user_id AS "actorUserId", metadata
        FROM system_audit_events
        WHERE created_at > $1 AND metadata->>'templateId' = $2
        ORDER BY sequence DESC
        LIMIT 1
      `,
      [Math.floor(now() / 1000) - REPEATED_RECORD_SECONDS, was.id],
    );

    if (
      latest?.actorUserId === user.id &&
      outline(latest.metadata) === outline(metadata)
    ) {
      return;
    }

    await recordSystemAuditEvent(
      {
        actorEmail: user.email,
        actorUserId: user.id,
        event: "shared_template_changed",
        ipAddress: getClientIpAddress(request.headers),
        metadata,
        userAgent: getRequestUserAgent(request.headers),
      },
      tx,
    );
  };
}

type SharedTemplate = { id: string; name: string };

/**
 * A closed account's shared templates, with their rows taken before the
 * audit chain is. Saving a template takes its row and then the chain, so in
 * the other order a save at the same moment and the account's deletion would
 * each hold what the other waits for.
 */
export async function lockSharedTemplates(
  userId: string,
  tx: DbExecutor,
): Promise<SharedTemplate[]> {
  return queryMany<SharedTemplate>(
    tx,
    `
      SELECT id, name
      FROM templates
      WHERE user_id = $1 AND shared_with_teams
      ORDER BY id
      FOR UPDATE
    `,
    [userId],
  );
}

/**
 * Records where each of them went: to an administrator, or away with the
 * account when there was none. In the transaction that closes the account.
 */
export async function recordClosedAccountTemplates(
  templates: readonly SharedTemplate[],
  account: { email: string | null; id: string },
  tx: DbExecutor,
): Promise<void> {
  if (templates.length === 0) {
    return;
  }

  const newOwners = new Map(
    (
      await queryMany<{ email: string; id: string; userId: string }>(
        tx,
        `
          SELECT t.id, u.id AS "userId", u.email
          FROM templates t
          JOIN "user" u ON u.id = t.user_id
          WHERE t.id = ANY($1::text[]) AND t.user_id <> $2
        `,
        [templates.map((template) => template.id), account.id],
      )
    ).map((owner) => [owner.id, owner]),
  );

  for (const { id, name } of templates) {
    const newOwner = newOwners.get(id);

    await recordSystemAuditEvent(
      {
        actorEmail: null,
        // The daily job does it, not a person, as with the account itself.
        actorType: "system",
        actorUserId: null,
        event: newOwner
          ? "shared_template_handed_over"
          : "shared_template_deleted",
        metadata: {
          ownerEmail: account.email,
          reason: "account_closed",
          templateId: id,
          templateName: name,
          ...(newOwner ? { newOwnerEmail: newOwner.email } : {}),
        },
        targetUserId: newOwner?.userId ?? account.id,
      },
      tx,
    );
  }
}
