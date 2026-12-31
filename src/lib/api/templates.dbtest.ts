import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import type * as TemplateRouteModule from "../../app/api/v1/templates/[id]/route.ts";
import type * as TemplatesRouteModule from "../../app/api/v1/templates/route.ts";
import { createApiKey } from "../api-keys.ts";
import { replaceDbPoolForTests } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import {
  createDraftEnvelope,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
} from "../envelopes.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { API_TEMPLATE_SAVE_LIMIT } from "./templates.ts";

// The public API's template routes against a real Postgres and real files:
// a key saves an envelope as a template, shares it, stops sharing it and
// deletes it. Run with `npm run test:db`.

const SRC_DIR = path.resolve(import.meta.dirname, "../..");

// The API's responses come from next/server, and app routes use @/ aliases,
// which Next.js resolves for itself. Plain Node needs the file names.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^next\/[a-z-]+$/.test(specifier)) {
      return nextResolve(`${specifier}.js`, context);
    }

    if (specifier.startsWith("@/")) {
      const target = path.join(SRC_DIR, specifier.slice(2));
      const resolved = existsSync(`${target}.ts`)
        ? `${target}.ts`
        : path.join(target, "index.ts");

      return nextResolve(pathToFileURL(resolved).href, context);
    }

    return nextResolve(specifier, context);
  },
});

const SETTINGS = [
  "APP_URL",
  "DATABASE_URL",
  "EMAIL_CAPTURE_DIR",
  "EMAIL_DRIVER",
  "STORAGE_DRIVER",
  "STORAGE_LOCAL_DIR",
] as const;

const BASE_URL = "http://localhost:3000/api/v1/templates";

let database: pg.Pool | undefined;
let replaced: pg.Pool | null = null;
let workDir: string;
let storageService: StorageService;
let sourcePdf: Uint8Array;
let templatesRoute: typeof TemplatesRouteModule;
let templateRoute: typeof TemplateRouteModule;
const createdUsers: string[] = [];
const createdTeams: string[] = [];
const createdKeys: string[] = [];
const settingsBefore = new Map<string, string | undefined>();

/** The test database, once `before` has opened it. */
function db(): pg.Pool {
  assert.ok(database, "The test database did not open.");
  return database;
}

before(async () => {
  database = await openTestDatabase();
  replaced = replaceDbPoolForTests(database);
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-api-templates-"));

  for (const name of SETTINGS) {
    settingsBefore.set(name, process.env[name]);
  }

  process.env.APP_URL = "http://localhost:3000";
  process.env.DATABASE_URL =
    process.env.E2E_DATABASE_URL ??
    "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e";
  process.env.EMAIL_CAPTURE_DIR = path.join(workDir, "outbox");
  process.env.EMAIL_DRIVER = "capture";
  process.env.STORAGE_DRIVER = "local";
  process.env.STORAGE_LOCAL_DIR = path.join(workDir, "storage");
  storageService = createStorageService();

  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);
  sourcePdf = await pdf.save();

  templatesRoute = await import("../../app/api/v1/templates/route.ts");
  templateRoute = await import("../../app/api/v1/templates/[id]/route.ts");
});

after(async () => {
  // Nothing to clean up if the database never opened, and its own error
  // is the one that matters.
  if (!database) {
    return;
  }

  const pool = database;

  try {
    // api_idempotency has no foreign key to the key, so its rows go first.
    await pool.query(
      `delete from public.api_idempotency where api_key_id = any($1)`,
      [createdKeys],
    );
    await pool.query(`delete from teams where id = any($1)`, [createdTeams]);
    await pool.query(`delete from public."user" where id = any($1)`, [
      createdUsers,
    ]);
  } finally {
    replaceDbPoolForTests(replaced ?? pool);
    await pool.end();

    for (const [name, value] of settingsBefore) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }

    await rm(workDir, { force: true, recursive: true });
  }
});

/** An administrator with a read-only key and a key that can write. */
async function createAdministrator() {
  const userId = randomUUID();
  const email = `${userId}@example.test`;

  createdUsers.push(userId);
  await db().query(
    `
      insert into public."user" (id, name, email, role, "emailVerified")
      values ($1, 'Ada Admin', $2, 'admin', true)
    `,
    [userId, email],
  );

  const read = await createApiKey(
    { email, userId },
    { expiresInDays: null, name: "Reader", scope: "read" },
    db(),
  );
  const write = await createApiKey(
    { email, userId },
    { expiresInDays: null, name: "Writer", scope: "write" },
    db(),
  );

  createdKeys.push(read.summary.id, write.summary.id);

  return {
    email,
    readKey: read.key,
    userId,
    writeKey: write.key,
    writeKeyId: write.summary.id,
  };
}

/** A draft of this account's for one signer, with a signature field. */
async function createDraft(userId: string) {
  const draft = await createDraftEnvelope(
    userId,
    { sourcePdf: { body: sourcePdf, filename: "nda.pdf" }, title: "NDA" },
    { database: db(), storageService },
  );
  const saved = await replaceDraftEnvelopeSigners(
    userId,
    draft.envelope.id,
    { signers: [{ email: "riley@example.test", name: "Riley Recipient" }] },
    db(),
  );

  await replaceDraftEnvelopeFields(
    userId,
    draft.envelope.id,
    {
      fields: [
        {
          height: 0.05,
          page: 1,
          required: true,
          signerId: saved.signers[0]!.id,
          type: "signature",
          width: 0.3,
          x: 0.1,
          y: 0.8,
        },
      ],
    },
    db(),
  );

  return draft.envelope.id;
}

type Answer = {
  body: Record<string, unknown>;
  headers: Headers;
  status: number;
};

async function answer(response: Response): Promise<Answer> {
  return {
    body: (await response.json()) as Record<string, unknown>,
    headers: response.headers,
    status: response.status,
  };
}

function request(
  url: string,
  key: string | null,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(url, {
    body:
      body === undefined || typeof body === "string"
        ? body
        : JSON.stringify(body),
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    method,
  });
}

const save = async (
  key: string | null,
  body: unknown,
  headers?: Record<string, string>,
) =>
  answer(
    await templatesRoute.POST(request(BASE_URL, key, "POST", body, headers)),
  );
const share = async (key: string | null, id: string, body: unknown) =>
  answer(
    await templateRoute.PATCH(
      request(`${BASE_URL}/${id}`, key, "PATCH", body),
      { params: Promise.resolve({ id }) },
    ),
  );
const remove = async (key: string | null, id: string) =>
  answer(
    await templateRoute.DELETE(request(`${BASE_URL}/${id}`, key, "DELETE"), {
      params: Promise.resolve({ id }),
    }),
  );

/** What this key's list says of one template, if it is there. */
async function listed(key: string, templateId: string) {
  const { body, status } = await answer(
    await templatesRoute.GET(request(BASE_URL, key)),
  );

  assert.equal(status, 200);

  return (body.data as Array<Record<string, unknown>>).find(
    (template) => template.id === templateId,
  );
}

async function countTemplates(userId: string) {
  const result = await db().query<{ total: number }>(
    `select count(*)::int as total from templates where user_id = $1`,
    [userId],
  );

  return result.rows[0]!.total;
}

async function templateFile(templateId: string) {
  const result = await db().query<{ key: string }>(
    `select source_pdf_key as key from templates where id = $1`,
    [templateId],
  );

  return result.rows[0]!.key;
}

/** What the site audit trail has about this template, oldest first. */
async function auditOf(templateId: string) {
  const result = await db().query<{
    actor: string;
    event: string;
    metadata: Record<string, unknown>;
  }>(
    `
      select actor_user_id as actor, event, metadata
      from system_audit_events
      where metadata ->> 'templateId' = $1
      order by sequence
    `,
    [templateId],
  );

  return result.rows;
}

function assertRefused(
  found: Answer,
  status: number,
  code: string,
  message?: RegExp,
) {
  const error = found.body.error as { code: string; message: string };

  assert.equal(found.status, status, JSON.stringify(found.body));
  assert.equal(error.code, code);

  if (message) {
    assert.match(error.message, message);
  }
}

test("a key saves one of its administrator's envelopes as a template", async () => {
  const ada = await createAdministrator();
  const envelopeId = await createDraft(ada.userId);
  const saved = await save(ada.writeKey, {
    envelopeId,
    name: "  Mutual NDA ",
    roleNames: ["Client"],
  });
  const id = String(saved.body.id);

  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(saved.body, {
    id,
    name: "Mutual NDA",
    object: "template",
    owner: null,
    roles: ["Client"],
    shared: false,
  });
  assert.deepEqual(await listed(ada.readKey, id), saved.body);
  assert.deepEqual(await auditOf(id), []);

  // Left out, the roles are numbered.
  const plain = await save(ada.writeKey, { envelopeId, name: "Plain NDA" });

  assert.equal(plain.status, 201);
  assert.deepEqual(plain.body.roles, ["Signer 1"]);
});

test("a retry of a save with the same Idempotency-Key makes no second template", async () => {
  const ada = await createAdministrator();
  const body = { envelopeId: await createDraft(ada.userId), name: "NDA" };
  const headers = { "idempotency-key": "nda-1" };
  const first = await save(ada.writeKey, body, headers);
  const retried = await save(ada.writeKey, body, headers);

  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(retried.status, 201);
  assert.deepEqual(retried.body, first.body);
  assert.equal(retried.headers.get("idempotent-replayed"), "true");
  assert.equal(await countTemplates(ada.userId), 1);
  assertRefused(
    await save(ada.writeKey, { ...body, name: "Other" }, headers),
    422,
    "idempotency_key_reused",
  );
});

test("a save that is not allowed, or not understood, is refused and keeps nothing", async () => {
  const ada = await createAdministrator();
  const odo = await createAdministrator();
  const good = {
    envelopeId: await createDraft(ada.userId),
    name: "Mutual NDA",
    roleNames: ["Client"],
  };
  const refusals: Array<[string | null, unknown, number, string, RegExp?]> = [
    [null, good, 401, "unauthorized"],
    [ada.readKey, good, 403, "forbidden", /read-only/],
    [ada.writeKey, "{ envelopeId", 400, "invalid_request", /not valid JSON/],
    [ada.writeKey, [good], 400, "invalid_request"],
    [ada.writeKey, { ...good, name: " " }, 400, "invalid_request", /^name: /],
    [
      ada.writeKey,
      { ...good, envelopeId: undefined },
      400,
      "invalid_request",
      /^envelopeId: /,
    ],
    [
      ada.writeKey,
      { ...good, shared: "yes" },
      400,
      "invalid_request",
      /^shared: /,
    ],
    // One name for each signer of the envelope, and it has one signer.
    [
      ada.writeKey,
      { ...good, roleNames: ["Client", "Us"] },
      409,
      "wrong_state",
    ],
    // Another administrator's envelope is not there for this key.
    [odo.writeKey, good, 404, "not_found", /^Envelope not found\.$/],
  ];

  for (const [key, body, status, code, message] of refusals) {
    assertRefused(await save(key, body), status, code, message);
  }

  assert.equal(await countTemplates(ada.userId), 0);
  assert.equal(await countTemplates(odo.userId), 0);
});

test("the owner's key shares a template and stops, and the site audit trail names the key", async () => {
  const ada = await createAdministrator();
  const odo = await createAdministrator();
  const saved = await save(ada.writeKey, {
    envelopeId: await createDraft(ada.userId),
    name: "Mutual NDA",
    shared: true,
  });
  const id = String(saved.body.id);

  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal(saved.body.shared, true);
  assert.deepEqual(await listed(odo.readKey, id), {
    ...saved.body,
    owner: { email: ada.email },
  });

  // It is not the other administrator's to stop sharing.
  assertRefused(
    await share(odo.writeKey, id, { shared: false }),
    404,
    "not_found",
    /^Template not found\.$/,
  );

  const stopped = await share(ada.writeKey, id, { shared: false });

  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.deepEqual(stopped.body, { ...saved.body, shared: false });
  assert.equal(await listed(odo.readKey, id), undefined);

  // Asked again, nothing changes and nothing is recorded.
  assert.equal((await share(ada.writeKey, id, { shared: false })).status, 200);

  // A body that asks for anything else is refused, not half obeyed.
  assertRefused(
    await share(ada.writeKey, id, { name: "Renamed", shared: true }),
    400,
    "invalid_request",
    /name/,
  );
  assertRefused(
    await share(ada.readKey, id, { shared: true }),
    403,
    "forbidden",
  );
  assertRefused(await share(null, id, { shared: true }), 401, "unauthorized");

  const recorded = (shared: boolean) => ({
    actor: ada.userId,
    event: "template_sharing_changed",
    metadata: {
      apiKeyId: ada.writeKeyId,
      shared,
      templateId: id,
      templateName: "Mutual NDA",
    },
  });

  assert.deepEqual(await auditOf(id), [recorded(true), recorded(false)]);
});

test("a key deletes its administrator's own template, or one that someone else shared", async () => {
  const ada = await createAdministrator();
  const odo = await createAdministrator();
  const envelopeId = await createDraft(ada.userId);
  const own = await save(ada.writeKey, { envelopeId, name: "My own NDA" });
  const ownId = String(own.body.id);
  const file = await templateFile(ownId);

  assertRefused(await remove(ada.readKey, ownId), 403, "forbidden");
  // Private, it is not there for another administrator.
  assertRefused(await remove(odo.writeKey, ownId), 404, "not_found");
  assert.equal((await storageService.headObject(file)).exists, true);

  const deleted = await remove(ada.writeKey, ownId);

  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body, {
    deleted: true,
    id: ownId,
    object: "template",
  });
  assert.equal((await storageService.headObject(file)).exists, false);
  assert.equal(await listed(ada.readKey, ownId), undefined);
  assertRefused(await remove(ada.writeKey, ownId), 404, "not_found");
  assert.deepEqual(await auditOf(ownId), []);

  const shared = await save(ada.writeKey, {
    envelopeId,
    name: "Shared NDA",
    shared: true,
  });
  const sharedId = String(shared.body.id);

  assert.equal((await remove(odo.writeKey, sharedId)).status, 200);
  assert.deepEqual((await auditOf(sharedId)).at(-1), {
    actor: odo.userId,
    event: "shared_template_deleted",
    metadata: {
      apiKeyId: odo.writeKeyId,
      ownerEmail: ada.email,
      templateId: sharedId,
      templateName: "Shared NDA",
    },
  });
});

test("a key that has saved its share of templates for now is told to wait", async () => {
  const ada = await createAdministrator();
  const body = { envelopeId: await createDraft(ada.userId), name: "NDA" };

  for (let saves = 0; saves < API_TEMPLATE_SAVE_LIMIT.limit; saves += 1) {
    assert.equal((await save(ada.writeKey, body)).status, 201);
  }

  const refused = await save(ada.writeKey, body);

  assertRefused(refused, 429, "rate_limited", /too many templates/);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  assert.equal(await countTemplates(ada.userId), API_TEMPLATE_SAVE_LIMIT.limit);
});
