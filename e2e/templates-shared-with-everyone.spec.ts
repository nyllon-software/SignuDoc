import { expect, type Page, test } from "@playwright/test";
import pg from "pg";

import { e2eDatabaseUrl } from "../playwright.config";
import { E2E_PASSWORD, signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";
import { startSignInWindowAfresh } from "./support/sign-in-limit";

// An administrator shares a template with everyone who has an account, on a
// team with them or not. admin.setup.ts sets up the install and its
// administrator first. Sharing with teams has its own test
// (templates-shared-with-teams.spec.ts).

const TEMPLATE = "Everyone's mutual NDA";
const ROLE_NAME = "Counterparty";

function templateItem(page: Page) {
  return page.getByRole("listitem").filter({
    has: page.getByRole("heading", { exact: true, name: TEMPLATE }),
  });
}

test("an administrator shares a template with everyone, and stops", async ({
  browser,
  page: adminPage,
}, testInfo) => {
  const runId = String(Date.now());
  const colleague = {
    email: `cole.colleague+${runId}@example.com`,
    name: "Cole Colleague",
  };
  const database = new pg.Client({ connectionString: e2eDatabaseUrl });

  await database.connect();

  try {
    await startSignInWindowAfresh(database);

    const context = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const colleaguePage = await context.newPage();

    await test.step("a colleague on no team makes an account", async () => {
      await colleaguePage.goto("/signup");
      await colleaguePage.getByLabel("Full name").fill(colleague.name);
      await colleaguePage.getByLabel("Email").fill(colleague.email);
      await colleaguePage.getByLabel("Password").fill(E2E_PASSWORD);
      await colleaguePage.getByRole("button", { name: "Sign up" }).click();

      const verification = await waitForEmail({
        template: "email_verification",
        to: colleague.email,
      });

      await colleaguePage.goto(
        extractLink(verification.text, "/api/auth/verify-email"),
      );
      await expect(colleaguePage).toHaveURL(/\/login/);
      await colleaguePage.getByLabel("Email").fill(colleague.email);
      await colleaguePage.getByLabel("Password").fill(E2E_PASSWORD);
      await colleaguePage.getByRole("button", { name: "Log in" }).click();
      await expect(colleaguePage).toHaveURL(/\/dashboard$/);
    });

    await test.step("the administrator saves a template and shares it with everyone", async () => {
      await signInAsAdministrator(adminPage);
      await adminPage.goto("/envelopes/new");
      await adminPage.getByLabel("Envelope title").fill("Mutual NDA, Acme");
      await adminPage
        .getByLabel("Upload PDF")
        .setInputFiles(await writeSamplePdf(testInfo.outputPath("nda.pdf")));
      await adminPage.getByRole("button", { name: "Next ->" }).click();
      await adminPage.getByLabel("Signer 1 name").fill("Casey Client");
      await adminPage
        .getByLabel("Signer 1 email")
        .fill(`casey.client+${runId}@example.com`);
      await adminPage.getByRole("button", { name: "Next →" }).click();
      await expect(adminPage).toHaveURL(/\/prepare$/);
      await adminPage
        .getByRole("button", { exact: true, name: "Signature" })
        .click();

      const target = adminPage.getByLabel("Place Signature on page 1");
      const box = (await target.boundingBox())!;

      await target.click({
        position: { x: box.width * 0.3, y: box.height * 0.6 },
      });
      await expect(adminPage.getByRole("status")).toHaveText("Saved");

      const envelopeId =
        /\/envelopes\/([^/]+)\/prepare$/.exec(adminPage.url())?.[1] ?? "";

      await adminPage.goto(`/envelopes/${envelopeId}`);
      await adminPage.getByRole("button", { name: "Save as template" }).click();

      const dialog = adminPage.getByRole("dialog", {
        name: "Save as a template",
      });

      await dialog.getByLabel("Template name").fill(TEMPLATE);
      await dialog.getByRole("textbox", { name: /^Signer 1/ }).fill(ROLE_NAME);
      await dialog.getByRole("button", { name: "Save template" }).click();
      await expect(
        adminPage.getByText(`Saved as the template “${TEMPLATE}”.`),
      ).toBeVisible();

      // Not shared: the colleague has nothing.
      await colleaguePage.goto("/templates");
      await expect(templateItem(colleaguePage)).toHaveCount(0);

      await adminPage.goto("/templates");

      // However many buttons there are, the name is there to be read.
      const size = adminPage.viewportSize()!;

      for (const width of [390, 640, 768, 900, 1024, 1280]) {
        await adminPage.setViewportSize({ height: size.height, width });

        const name = await templateItem(adminPage)
          .getByRole("heading")
          .evaluate((heading) => ({
            covered: heading.scrollWidth > heading.clientWidth,
            page: document.documentElement.scrollWidth > window.innerWidth,
          }));

        expect(name, `at ${String(width)} px`).toEqual({
          covered: false,
          page: false,
        });
        await adminPage.screenshot({
          path: testInfo.outputPath(`templates-${String(width)}.png`),
        });
      }

      await adminPage.setViewportSize(size);
      await templateItem(adminPage)
        .getByRole("button", {
          name: `Share the template ${TEMPLATE} with everyone`,
        })
        .click();
      await expect(
        templateItem(adminPage).getByText("Shared with everyone"),
      ).toBeVisible();
      // One switch, not two: nothing about teams while everyone has it.
      await expect(
        templateItem(adminPage).getByRole("button", {
          name: `Stop sharing the template ${TEMPLATE}`,
        }),
      ).toHaveCount(1);
      await adminPage.screenshot({
        path: testInfo.outputPath("administrator.png"),
      });
    });

    await test.step("the colleague sees it, uses it, and can change nothing about it", async () => {
      await colleaguePage.goto("/templates");
      await expect(
        colleaguePage.getByRole("heading", { name: "Shared with me" }),
      ).toBeVisible();

      const shared = templateItem(colleaguePage);

      await expect(
        shared.getByRole("button", { name: /Delete|[Ss]har/ }),
      ).toHaveCount(0);
      await colleaguePage.screenshot({
        path: testInfo.outputPath("colleague.png"),
      });

      const useLink = shared.getByRole("link", { name: "Use template" });
      const templateId =
        /\/templates\/([^/]+)\/use$/.exec(
          (await useLink.getAttribute("href")) ?? "",
        )?.[1] ?? "";

      // Nor behind the page's back.
      for (const shared of [true, false]) {
        const refused = await colleaguePage.request.patch(
          `/api/templates/${templateId}`,
          { data: { sharedWithEveryone: shared, sharedWithTeams: shared } },
        );

        expect(refused.status()).toBe(404);
      }

      expect(
        (
          await colleaguePage.request.delete(`/api/templates/${templateId}`)
        ).status(),
      ).toBe(404);

      await useLink.click();
      await colleaguePage
        .getByLabel("Envelope title")
        .fill("Mutual NDA, Globex");
      await colleaguePage.getByLabel(`${ROLE_NAME} name`).fill("Gale Globex");
      await colleaguePage
        .getByLabel(`${ROLE_NAME} email`)
        .fill(`gale.globex+${runId}@example.com`);
      await colleaguePage.getByRole("button", { name: "Create draft" }).click();
      await expect(colleaguePage).toHaveURL(/\/envelopes\/[^/]+\/review$/);
    });

    await test.step("the administrator stops, and it is gone for the colleague", async () => {
      await adminPage.goto("/templates");
      await templateItem(adminPage)
        .getByRole("button", { name: `Stop sharing the template ${TEMPLATE}` })
        .click();
      await expect(
        templateItem(adminPage).getByRole("button", {
          name: `Share the template ${TEMPLATE} with everyone`,
        }),
      ).toBeVisible();
      await expect(
        templateItem(adminPage).getByText("Shared with everyone"),
      ).toHaveCount(0);
      await colleaguePage.goto("/templates");
      await expect(templateItem(colleaguePage)).toHaveCount(0);
    });

    await test.step("the audit trail has each change, and who used it", async () => {
      const events = await database.query<{
        event: string;
        everyone: string | null;
        shared: string | null;
      }>(
        `
          select event, metadata ->> 'everyone' as everyone,
            metadata ->> 'shared' as shared
          from system_audit_events
          where metadata ->> 'templateName' = $1
          order by sequence
        `,
        [TEMPLATE],
      );

      expect(events.rows).toEqual([
        {
          event: "template_sharing_changed",
          everyone: "true",
          shared: "true",
        },
        { event: "shared_template_used", everyone: null, shared: null },
        { event: "template_sharing_changed", everyone: null, shared: "false" },
      ]);
    });

    await context.close();
  } finally {
    await database.end();
  }
});
