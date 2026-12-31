import {
  type DbPool,
  getDb,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import { readAdminEmailDomains } from "./admin-domains.ts";
import { ROLE_CHANGE_LOCK_ID } from "./people.ts";
import { recordSystemAuditEvent } from "./services/system-audit.ts";
import type { EnvSource } from "./utils/env.ts";

/**
 * Makes an account an administrator because its address is at one of the
 * domains in ADMIN_EMAIL_DOMAINS (admin-domains.ts). Called when the account
 * signs in. Returns whether the role changed.
 *
 * The address has to be confirmed: the domain is the whole reason for the
 * role, so an address nobody has shown they hold must not carry it. An
 * account on its way to being closed is left alone, as setPersonRole leaves
 * it. The change is written to the install's trail as the system's own.
 */
export async function makeDomainAdministrator(
  userId: string,
  {
    database = getDb(),
    env = process.env,
  }: { database?: DbPool; env?: EnvSource } = {},
): Promise<boolean> {
  const domains = readAdminEmailDomains(env);

  if (domains.length === 0) {
    return false;
  }

  return withTransaction(async (tx) => {
    // A sign-in must not wait long behind another role change.
    await tx.query("SET LOCAL lock_timeout = '3s'");
    await tx.query("SELECT pg_advisory_xact_lock($1)", [ROLE_CHANGE_LOCK_ID]);

    const promoted = await queryOne<{ email: string; name: string }>(
      tx,
      `
        UPDATE "user" u
        SET role = 'admin', "updatedAt" = now()
        WHERE u.id = $1
          AND u.role <> 'admin'
          AND u."emailVerified"
          AND lower(substring(u.email from '@([^@]+)$')) = ANY($2::text[])
          AND NOT EXISTS (
            SELECT 1 FROM account_closure_requests c WHERE c.user_id = u.id
          )
        RETURNING u.email, u.name
      `,
      [userId, domains],
    );

    if (!promoted) {
      return false;
    }

    await recordSystemAuditEvent(
      {
        actorType: "system",
        event: "role_changed",
        metadata: {
          from: "user",
          reason: "admin_email_domain",
          targetEmail: promoted.email,
          targetName: promoted.name,
          to: "admin",
        },
        targetUserId: userId,
      },
      tx,
    );

    return true;
  }, database);
}

/**
 * Better Auth's hook for it: looked at on every sign-in, after the session
 * is saved, so an account made before the setting was there gets the role
 * the next time it signs in. A failure here must not stop the sign-in: the
 * person is in either way, and the next sign-in tries again.
 */
export function domainAdministratorHooks(env: EnvSource) {
  return {
    session: {
      create: {
        after: async (session: { userId: string }) => {
          try {
            await makeDomainAdministrator(session.userId, { env });
          } catch (error) {
            console.error(
              `Could not check whether ${session.userId} is an administrator by domain:`,
              error,
            );
          }
        },
      },
    },
  };
}
