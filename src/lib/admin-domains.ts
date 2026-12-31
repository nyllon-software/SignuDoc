// Everyone at the organization's own email domains is an administrator, on
// an install that asks for it.
//
// ADMIN_EMAIL_DOMAINS names the domains, separated by commas or spaces. An
// account with a confirmed address at one of them becomes an administrator
// when it signs in (admin-domain-role.ts), and stays one:
// the role cannot be taken away from it while the setting names its domain.
// Not set, none of this does anything, and an account is an administrator
// only when another administrator makes it one.
//
// This file runs in tests without a database, so it holds only the reading
// of the setting.

import { readEnv, type EnvSource } from "./utils/env.ts";

// A domain as it stands after the "@" of an address: labels of letters,
// digits and hyphens with dots between them. Anything else in the setting is
// a mistake and is left out, so a stray character cannot widen the rule.
const DOMAIN = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

/** The domains whose accounts are administrators, lower case, each once. */
export function readAdminEmailDomains(env: EnvSource = process.env): string[] {
  const setting = readEnv(env, "ADMIN_EMAIL_DOMAINS") ?? "";
  const domains = setting
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase().replace(/^@/, ""))
    .filter((entry) => DOMAIN.test(entry));

  return [...new Set(domains)];
}

/** The part of an address after its last "@", lower case, or null. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");

  if (at <= 0 || at === email.length - 1) {
    return null;
  }

  return email
    .slice(at + 1)
    .trim()
    .toLowerCase();
}

/**
 * Whether an address is at one of the administrators' domains. The domain
 * has to be the same, not end the same: an address at
 * `example.org.example.com` is not at `example.org`.
 */
export function isAdminDomainEmail(
  email: string,
  domains: readonly string[] = readAdminEmailDomains(),
): boolean {
  const domain = emailDomain(email);

  return domain !== null && domains.includes(domain);
}

/**
 * Why the administrator role cannot be taken from an account, or null when
 * it can. The setting makes the account an administrator every time it signs
 * in, so taking the role away would only last until then. Saying so beats a
 * role that comes back by itself.
 */
export function describeDomainAdministrator(
  account: { email: string; emailVerified: boolean },
  env: EnvSource = process.env,
): string | null {
  const domains = readAdminEmailDomains(env);

  return account.emailVerified && isAdminDomainEmail(account.email, domains)
    ? `Everyone with an address at ${domains.join(" or ")} is an administrator here, so this role cannot be taken away. To take it away, change ADMIN_EMAIL_DOMAINS first.`
    : null;
}
