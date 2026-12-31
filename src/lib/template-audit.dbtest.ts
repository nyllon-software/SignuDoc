import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import { runRetentionSweep } from "./retention.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import {
  REPEATED_RECORD_SECONDS,
  templateChangeRecorder,
} from "./template-audit.ts";
import {
  createTemplateFromUpload,
  getTemplateEditorDataForUser,
  replaceTemplateFields,
  replaceTemplateRoles,
} from "./template-editing.ts";
import {
  deleteTemplate,
  setTemplateSharing,
  TemplateError,
} from "./templates.ts";

// What the site audit trail says of a shared template, against a real
// Postgres. Run with `npm run test:db`.

let database: pg.Pool;
let storageDir: string;
let storageService: StorageService;
let sourcePdf: Uint8Array;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), "signudoc-template-audit-"));
  storageService = createStorageService({
    env: { STORAGE_DRIVER: "local", STORAGE_LOCAL_DIR: storageDir },
  });

  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);
  sourcePdf = await pdf.save();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(storageDir, { force: true, recursive: true });
});

async function createUser(role: "admin" | "user" = "user") {
  const id = randomUUID();
  const user = { email: `${id}@example.test`, id };

  createdUsers.push(id);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, $3)`,
    [id, user.email, role],
  );

  return user;
}

async function createTemplate({ shared = true } = {}) {
  const user = await createUser();
  const { id: templateId } = await createTemplateFromUpload(
    user.id,
    {
      name: "Mutual NDA",
      sourcePdf: {
        body: sourcePdf,
        contentType: "application/pdf",
        filename: "nda.pdf",
      },
    },
    { database, storageService },
  );

  if (shared) {
    await setTemplateSharing(
      user.id,
      templateId,
      { sharedWithTeams: true },
      database,
    );
  }

  const clock = { minutesLater: 0 };

  return {
    clock,
    onChange: templateChangeRecorder(
      {
        request: new Request("https://sign.example.test/", {
          headers: { "user-agent": "Test browser" },
        }),
        user,
      },
      () => Date.now() + clock.minutesLater * 60_000,
    ),
    templateId,
    user,
  };
}

type Template = Awaited<ReturnType<typeof createTemplate>>;

function saveRoles(
  { onChange, templateId, user }: Template,
  roles: unknown[],
  expectedRevision?: number,
) {
  return replaceTemplateRoles(
    user.id,
    templateId,
    { expectedRevision, roles },
    database,
    onChange,
  );
}

function saveFields(
  { onChange, templateId, user }: Template,
  fields: unknown[],
) {
  return replaceTemplateFields(
    user.id,
    templateId,
    { fields },
    database,
    onChange,
  );
}

async function firstRoleId({ templateId, user }: Template) {
  const data = await getTemplateEditorDataForUser(user.id, templateId, {
    database,
    storageService,
  });

  return data!.roles[0]!.id;
}

function field(signerId: string, type: string, y: number) {
  return {
    height: 0.03,
    id: `field-${type}`,
    page: 1,
    required: true,
    signerId,
    type,
    width: 0.2,
    x: 0.1,
    y,
  };
}

async function recordsOf(templateId: string) {
  const result = await database.query<{
    actorEmail: string | null;
    actorUserId: string | null;
    event: string;
    metadata: Record<string, unknown>;
    userAgent: string | null;
  }>(
    `
      select actor_email as "actorEmail", actor_user_id as "actorUserId",
        event, metadata, user_agent as "userAgent"
      from system_audit_events
      where metadata ->> 'templateId' = $1
      order by sequence
    `,
    [templateId],
  );

  return result.rows;
}

/** Asks for the account's closing, which the next sweep carries out. */
async function closeAccount(userId: string) {
  await database.query(
    `
      insert into account_closure_requests
        (user_id, requested_at, export_expires_at, purge_after_at, updated_at)
      values ($1, 1, 1, 1, 1)
    `,
    [userId],
  );
}

test("a change of a shared template's signers is on record with who they were, and saving them again is not", async () => {
  const template = await createTemplate();
  const before = await firstRoleId(template);
  const { roles } = await saveRoles(template, [
    { name: "Client" },
    { name: "Manager" },
  ]);
  const [client, manager] = roles.map(({ id, kind, name, step }) => ({
    id,
    kind,
    name,
    step,
  }));

  await saveRoles(template, [client, manager]);
  // The same two the other way round: whoever is first now signs first.
  await saveRoles(template, [
    { ...manager, step: 1 },
    { ...client, step: 2 },
  ]);
  // The manager approves from now on, and an approver has no fields.
  await saveFields(template, [field(manager!.id, "text", 0.2)]);
  await saveRoles(template, [
    { ...manager, kind: "approver", step: 1 },
    { ...client, step: 2 },
  ]);

  const records = (await recordsOf(template.templateId)).filter(
    ({ metadata }) => metadata.what === "signers",
  );
  const base = {
    fieldsRemoved: 0,
    templateId: template.templateId,
    templateName: "Mutual NDA",
    what: "signers",
  };
  const clientFirst = [
    { ...client, step: 1 },
    { ...manager, step: 2 },
  ];
  const managerFirst = [
    { ...manager, step: 1 },
    { ...client, step: 2 },
  ];

  assert.deepEqual(
    records.map(({ metadata }) => metadata),
    [
      {
        ...base,
        previousSigners: [
          { id: before, kind: "signer", name: "Signer 1", step: 1 },
        ],
        signers: clientFirst,
      },
      { ...base, previousSigners: clientFirst, signers: managerFirst },
      {
        ...base,
        fieldsRemoved: 1,
        previousSigners: managerFirst,
        signers: [
          { ...manager, kind: "approver", step: 1 },
          { ...client, step: 2 },
        ],
      },
    ],
  );
  assert.deepEqual(
    { ...records[0], metadata: null },
    {
      actorEmail: template.user.email,
      actorUserId: template.user.id,
      event: "shared_template_changed",
      metadata: null,
      userAgent: "Test browser",
    },
  );
});

test("moving fields about is one record, not one for each save", async () => {
  const template = await createTemplate();
  const signature = field(await firstRoleId(template), "signature", 0.1);
  const count = async () => (await recordsOf(template.templateId)).length;

  // The editor saves as its user goes.
  await saveFields(template, [signature]);
  await saveFields(template, [{ ...signature, y: 0.2 }]);
  await saveFields(template, [{ ...signature, y: 0.3 }]);
  assert.deepEqual(
    (await recordsOf(template.templateId)).map(({ metadata }) => metadata),
    [
      {
        templateId: template.templateId,
        templateName: "Mutual NDA",
        what: "fields",
      },
    ],
  );

  // Later, it is a record of its own. Saving what is there already is not.
  template.clock.minutesLater += REPEATED_RECORD_SECONDS / 60 + 1;
  await saveFields(template, [{ ...signature, y: 0.3 }]);
  assert.equal(await count(), 1);
  await saveFields(template, [{ ...signature, y: 0.4 }]);
  assert.equal(await count(), 2);
});

test("nothing is recorded of a private template", async () => {
  const template = await createTemplate({ shared: false });

  await saveFields(template, [
    field(await firstRoleId(template), "signature", 0.1),
  ]);
  await saveRoles(template, [{ name: "Client" }]);

  const deleted = await deleteTemplate(template.user.id, template.templateId, {
    database,
    storageService,
  });

  assert.equal(deleted.wasShared, false);
  assert.deepEqual(await recordsOf(template.templateId), []);
});

test("a refused change is not on record, and a change that cannot be recorded is not made", async () => {
  const template = await createTemplate();

  await assert.rejects(
    saveRoles(template, [{ name: "Client" }], 41),
    (error: unknown) =>
      error instanceof TemplateError && error.statusCode === 409,
  );
  assert.deepEqual(await recordsOf(template.templateId), []);

  await assert.rejects(
    replaceTemplateRoles(
      template.user.id,
      template.templateId,
      { roles: [{ name: "Client" }] },
      database,
      async () => {
        throw new Error("the audit trail is out of reach");
      },
    ),
    /out of reach/,
  );

  const data = await getTemplateEditorDataForUser(
    template.user.id,
    template.templateId,
    { database, storageService },
  );

  assert.deepEqual(
    data?.roles.map((role) => role.name),
    ["Signer 1"],
  );
});

test("a closed account's shared template is on record with who has it now", async () => {
  await createUser("admin");

  const template = await createTemplate();

  await closeAccount(template.user.id);
  await runRetentionSweep({ database, storageService });

  const owner = await database.query<{ email: string }>(
    `
      select u.email from templates t
      join public."user" u on u.id = t.user_id
      where t.id = $1
    `,
    [template.templateId],
  );

  assert.deepEqual(await recordsOf(template.templateId), [
    {
      actorEmail: null,
      actorUserId: null,
      event: "shared_template_handed_over",
      metadata: {
        newOwnerEmail: owner.rows[0]!.email,
        ownerEmail: template.user.email,
        reason: "account_closed",
        templateId: template.templateId,
        templateName: "Mutual NDA",
      },
      userAgent: null,
    },
  ]);
  await deleteTemplate(
    (
      await database.query<{ id: string }>(
        `select user_id as id from templates where id = $1`,
        [template.templateId],
      )
    ).rows[0]!.id,
    template.templateId,
    { database, storageService },
  );
});

test("saving a template while its account is being closed leaves neither waiting for the other", async () => {
  await createUser("admin");

  const template = await createTemplate();
  const signature = field(await firstRoleId(template), "signature", 0.1);

  await closeAccount(template.user.id);

  let sweep: ReturnType<typeof runRetentionSweep> | undefined;

  // The save holds the template's row. The closing comes in now, and waits
  // for that row; only then does the save want the audit chain.
  await replaceTemplateFields(
    template.user.id,
    template.templateId,
    { fields: [signature] },
    database,
    async (change, tx) => {
      sweep = runRetentionSweep({ database, storageService });

      for (let waited = 0; ; waited += 1) {
        const blocked = await database.query(
          `
            select 1 from pg_stat_activity
            where datname = current_database()
              and wait_event_type = 'Lock'
              and pg_backend_pid() <> pid
          `,
        );

        if (blocked.rowCount) {
          break;
        }

        assert.ok(waited < 200, "the closing never came to wait");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      await template.onChange(change, tx);
    },
  );

  assert.ok(!(await sweep)!.accountPurgeFailures.includes(template.user.id));
  assert.deepEqual(
    (await recordsOf(template.templateId)).map(({ event }) => event),
    ["shared_template_changed", "shared_template_handed_over"],
  );
});
