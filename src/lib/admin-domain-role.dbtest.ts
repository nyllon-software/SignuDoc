import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { makeDomainAdministrator } from "./admin-domain-role.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { PeopleError, setPersonRole } from "./people.ts";
import { listSystemAuditEvents } from "./services/system-audit.ts";

// Administrators by email domain against a real Postgres. The accounts these
// tests make have addresses at example.test. Run with `npm run test:db`.

const ADMIN_DOMAIN = { ADMIN_EMAIL_DOMAINS: "example.test" };

let database: pg.Pool;
let domainsBefore: string | undefined;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  domainsBefore = process.env.ADMIN_EMAIL_DOMAINS;
  delete process.env.ADMIN_EMAIL_DOMAINS;
});

after(async () => {
  if (domainsBefore === undefined) {
    delete process.env.ADMIN_EMAIL_DOMAINS;
  } else {
    process.env.ADMIN_EMAIL_DOMAINS = domainsBefore;
  }

  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
});

async function createUser({
  role = "user",
  verified = true,
}: { role?: "admin" | "user"; verified?: boolean } = {}) {
  const id = randomUUID();

  createdUsers.push(id);
  await database.query(
    `
      insert into public."user" (id, name, email, role, "emailVerified")
      values ($1, $2, $3, $4, $5)
    `,
    [id, `Person ${id.slice(0, 4)}`, `${id}@example.test`, role, verified],
  );

  return id;
}

async function roleOf(userId: string) {
  const result = await database.query<{ role: string }>(
    `select role from public."user" where id = $1`,
    [userId],
  );

  return result.rows[0]?.role;
}

function refusedWith(statusCode: number, message: RegExp) {
  return (error: unknown) =>
    error instanceof PeopleError &&
    error.statusCode === statusCode &&
    message.test(error.message);
}

async function roleChangesOf(userId: string) {
  return (await listSystemAuditEvents({ limit: 1000 }, database)).filter(
    (event) => event.event === "role_changed" && event.targetUserId === userId,
  );
}

test("an account at an administrators' domain becomes an administrator when it signs in", async () => {
  const member = await createUser();

  assert.equal(
    await makeDomainAdministrator(member, { database, env: ADMIN_DOMAIN }),
    true,
  );
  assert.equal(await roleOf(member), "admin");

  // The next sign-in changes nothing and records nothing more.
  assert.equal(
    await makeDomainAdministrator(member, { database, env: ADMIN_DOMAIN }),
    false,
  );

  const recorded = await roleChangesOf(member);

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.actorUserId, null);
  assert.deepEqual(
    {
      from: recorded[0]?.metadata?.from,
      reason: recorded[0]?.metadata?.reason,
      to: recorded[0]?.metadata?.to,
    },
    { from: "user", reason: "admin_email_domain", to: "admin" },
  );
});

test("the domain rule leaves alone everyone it is not about", async () => {
  const member = await createUser();
  const unverified = await createUser({ verified: false });
  const closing = await createUser();
  const lookalike = await createUser();

  await database.query(
    `
      insert into account_closure_requests
        (user_id, requested_at, export_expires_at, purge_after_at, updated_at)
      values ($1, 1, 2, 3, 1)
    `,
    [closing],
  );
  // The domain has to be the same, not only start or end the same.
  await database.query(`update public."user" set email = $2 where id = $1`, [
    lookalike,
    `${lookalike}@example.test.elsewhere.example`,
  ]);

  // No setting: nobody is promoted.
  assert.equal(
    await makeDomainAdministrator(member, { database, env: {} }),
    false,
  );
  // Another domain is named.
  assert.equal(
    await makeDomainAdministrator(member, {
      database,
      env: { ADMIN_EMAIL_DOMAINS: "test, other.example" },
    }),
    false,
  );

  for (const account of [unverified, closing, lookalike, randomUUID()]) {
    assert.equal(
      await makeDomainAdministrator(account, { database, env: ADMIN_DOMAIN }),
      false,
    );
  }

  for (const account of [member, unverified, closing, lookalike]) {
    assert.equal(await roleOf(account), "user");
    assert.equal((await roleChangesOf(account)).length, 0);
  }
});

test("an administrator by domain keeps the role while the setting names the domain", async () => {
  const administrator = await createUser({ role: "admin" });
  const member = await createUser({ role: "admin" });

  process.env.ADMIN_EMAIL_DOMAINS = ADMIN_DOMAIN.ADMIN_EMAIL_DOMAINS;
  await assert.rejects(
    setPersonRole(administrator, member, "user", database),
    refusedWith(409, /address at example\.test is an administrator here/),
  );
  assert.equal(await roleOf(member), "admin");

  // Without the setting the role is an administrator's to give and take.
  delete process.env.ADMIN_EMAIL_DOMAINS;
  await setPersonRole(administrator, member, "user", database);
  assert.equal(await roleOf(member), "user");
});
