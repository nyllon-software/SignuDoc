import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { expect, type Page, test } from "@playwright/test";
import pg from "pg";

import { e2eDatabaseUrl } from "../playwright.config";
import { E2E_PASSWORD, signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeLargePdf, writeSamplePdf } from "./support/sample-pdf";
import { startSignInWindowAfresh } from "./support/sign-in-limit";

// A sender puts another PDF in the place of a draft's, and keeps the earlier
// one. admin.setup.ts sets up the install first.

const PHONE = { height: 844, width: 390 };
const DESKTOP = { height: 900, width: 1440 };

/** Sends from the review page, and leaves what comes of it to the caller. */
async function pressSend(page: Page) {
  await page.getByRole("button", { name: "Send envelope" }).click();

  const confirmation = page.getByRole("dialog", {
    name: "Send this envelope?",
  });

  await confirmation.getByRole("checkbox").check();
  await confirmation.getByRole("button", { name: "Send now" }).click();
}

/**
 * Whether the page drawn in the field editor has something at the height of
 * the title, and at that of the line to sign on, which only the first
 * document has.
 */
async function whatTheEditorDraws(page: Page) {
  await expect(page.getByText("Rendering document page...")).toBeHidden();

  return page
    .locator("[data-field-viewport] canvas")
    .first()
    .evaluate((canvas: HTMLCanvasElement) => {
      const context = canvas.getContext("2d")!;
      const hasInk = (from: number, to: number) => {
        const top = Math.floor(canvas.height * from);
        const height = Math.floor(canvas.height * to) - top;
        const { data } = context.getImageData(0, top, canvas.width, height);

        return data.some(
          (value, index) =>
            index % 4 === 0 && value < 128 && (data[index + 3] ?? 0) > 128,
        );
      };

      return { line: hasInk(0.73, 0.76), title: hasInk(0.08, 0.13) };
    });
}

test("a sender replaces the document of a draft, and keeps the earlier one", async ({
  browser,
  page: adminPage,
}, testInfo) => {
  const runId = String(Date.now());
  const sender = { email: `dee.drafter+${runId}@example.com`, name: "Dee" };
  const signerEmail = `sasha.signer+${runId}@example.com`;
  const database = new pg.Client({ connectionString: e2eDatabaseUrl });
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  // Left open on the review step while the document is replaced.
  const reviewPage = await context.newPage();
  const replaceButton = page.getByRole("button", { name: "Replace document" });
  const dialog = page.getByRole("dialog", { name: "Replace document" });
  let envelopeId = "";

  await database.connect();

  try {
    await startSignInWindowAfresh(database);

    await test.step("a sender makes a draft with a field on each page", async () => {
      await page.goto("/signup");
      await page.getByLabel("Full name").fill(sender.name);
      await page.getByLabel("Email").fill(sender.email);
      await page.getByLabel("Password").fill(E2E_PASSWORD);
      await page.getByRole("button", { name: "Sign up" }).click();

      const verification = await waitForEmail({
        template: "email_verification",
        to: sender.email,
      });

      await page.goto(extractLink(verification.text, "/api/auth/verify-email"));
      await expect(page).toHaveURL(/\/login/);
      await page.getByLabel("Email").fill(sender.email);
      await page.getByLabel("Password").fill(E2E_PASSWORD);
      await page.getByRole("button", { name: "Log in" }).click();
      await expect(page).toHaveURL(/\/dashboard$/);

      await page.goto("/envelopes/new");
      await page.getByLabel("Envelope title").fill("NDA with a wrong file");
      await page
        .getByLabel("Upload PDF")
        .setInputFiles(await writeSamplePdf(testInfo.outputPath("wrong.pdf")));
      await page.getByRole("button", { name: "Next ->" }).click();
      await page.getByLabel("Signer 1 name").fill("Sasha Signer");
      await page.getByLabel("Signer 1 email").fill(signerEmail);
      await page.getByRole("button", { name: "Next →" }).click();
      await expect(page).toHaveURL(/\/prepare$/);

      for (const pageNumber of [1, 2]) {
        const target = page.getByLabel(
          `Place Signature on page ${String(pageNumber)}`,
        );

        if (pageNumber === 2) {
          await page.getByRole("button", { name: "Next page" }).click();
        }

        await page
          .getByRole("button", { exact: true, name: "Signature" })
          .click();

        const box = (await target.boundingBox())!;

        await target.click({
          position: { x: box.width * 0.3, y: box.height * 0.6 },
        });
        await expect(page.getByRole("status")).toHaveText("Saved");
      }

      envelopeId = /\/envelopes\/([^/]+)\/prepare$/.exec(page.url())?.[1] ?? "";
      await page.getByRole("button", { name: "Previous page" }).click();
      await expect
        .poll(() => whatTheEditorDraws(page))
        .toEqual({ line: true, title: true });
      await reviewPage.goto(`/envelopes/${envelopeId}/review`);
      await expect(reviewPage.getByText("wrong.pdf").first()).toBeVisible();
    });

    await test.step("they replace its document on a phone, with the keyboard", async () => {
      await page.setViewportSize(PHONE);
      await page.goto(`/envelopes/${envelopeId}`);
      await expect(page.getByText("wrong.pdf")).toBeVisible();
      await expect(page.getByText("Earlier versions")).toHaveCount(0);
      await replaceButton.focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();

      // The same file again is no replacement.
      await dialog
        .getByLabel("New PDF")
        .setInputFiles(testInfo.outputPath("wrong.pdf"));
      await dialog
        .getByRole("button", { exact: true, name: "Replace" })
        .click();
      await expect(dialog.getByRole("alert")).toHaveText(
        "This is the file the envelope already has.",
      );

      const right = await writeLargePdf(
        testInfo.outputPath("right.pdf"),
        40_000,
      );
      const chooser = page.waitForEvent("filechooser");

      await dialog.getByRole("button", { name: /Choose another PDF/ }).focus();
      await page.keyboard.press("Enter");
      await (await chooser).setFiles(right);
      await expect(dialog.getByText("right.pdf")).toBeVisible();
      await expect(dialog.locator("img")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("phone-choose.png") });
      await dialog
        .getByRole("button", { exact: true, name: "Replace" })
        .focus();
      await page.keyboard.press("Enter");

      const done = page.getByRole("dialog", { name: "Document replaced" });

      await expect(done.getByRole("status")).toContainText(
        "1 field was on a page that the new document does not have, so it was removed.",
      );
      await page.screenshot({ path: testInfo.outputPath("phone-done.png") });
      await done.getByRole("button", { name: "Close" }).click();
      await expect(page.getByText("right.pdf").first()).toBeVisible();
      await expect(page.getByText("Earlier versions")).toBeVisible();
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        ),
      ).toBeLessThanOrEqual(0);
      await page.getByText("Earlier versions").scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath("phone-list.png") });
    });

    const earlierUrl = `/api/envelopes/${envelopeId}/document-versions/1`;

    await test.step("the review page that still shows the earlier one sends nothing", async () => {
      await pressSend(reviewPage);
      await expect(
        reviewPage.getByText(
          "This envelope's document was replaced in the meantime. Reload the page to see the one it has now.",
        ),
      ).toBeVisible();
      await reviewPage.screenshot({
        path: testInfo.outputPath("review-refused.png"),
      });
      await reviewPage.reload();
      await expect(reviewPage.getByText("right.pdf").first()).toBeVisible();
      await expect(
        reviewPage.getByRole("button", { name: "Send envelope" }),
      ).toBeEnabled();
      await reviewPage.close();
    });

    await test.step("the editor shows the new document, with the field that is left", async () => {
      await page.setViewportSize(DESKTOP);
      await expect(
        page.getByText(
          "Document replaced: wrong.pdf (2 pages) by right.pdf (1 page)",
        ),
      ).toBeVisible();
      await page.screenshot({
        fullPage: true,
        path: testInfo.outputPath("page.png"),
      });
      await page.getByRole("link", { name: "Continue editing" }).click();
      await expect(page.getByText("Page 1 of 1")).toBeVisible();
      await expect
        .poll(() => whatTheEditorDraws(page))
        .toEqual({ line: false, title: true });
      await expect(
        page.getByRole("button", { name: /Sasha Signer 1 field placed/ }),
      ).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("editor.png") });
    });

    await test.step("a draft's earlier document is for its sender alone", async () => {
      await signInAsAdministrator(adminPage);

      const own = await page.request.get(earlierUrl);

      expect(own.status()).toBe(200);
      expect(own.headers()["content-type"]).toBe("application/pdf");
      expect(own.headers()["content-disposition"]).toContain("wrong.pdf");
      expect((await adminPage.request.get(earlierUrl)).status()).toBe(404);

      // Nor can an administrator replace it.
      const attempt = await adminPage.request.post(
        `/api/envelopes/${envelopeId}/document-versions`,
        {
          multipart: {
            file: {
              buffer: await readFile(testInfo.outputPath("wrong.pdf")),
              mimeType: "application/pdf",
              name: "wrong.pdf",
            },
            replaces: createHash("sha256")
              .update(await readFile(testInfo.outputPath("right.pdf")))
              .digest("hex"),
          },
        },
      );

      expect(attempt.status()).toBe(404);

      const stranger = await browser.newContext();

      expect((await stranger.request.get(earlierUrl)).status()).toBe(401);
      expect(
        (
          await stranger.request.post(
            `/api/envelopes/${envelopeId}/document-versions`,
          )
        ).status(),
      ).toBe(401);
      await stranger.close();
    });

    await test.step("once sent, it stays, and an administrator who opens it is on record", async () => {
      await page.getByRole("button", { name: "Next →" }).click();
      await expect(page).toHaveURL(/\/review$/);
      await pressSend(page);
      await expect(page).toHaveURL(/\/envelopes\/[^/]+$/);
      await expect(page.getByText("Earlier versions")).toBeVisible();
      await expect(replaceButton).toHaveCount(0);

      await adminPage.goto(`/envelopes/${envelopeId}`);
      await expect(adminPage.getByText("Earlier versions")).toBeVisible();
      expect((await adminPage.request.get(earlierUrl)).status()).toBe(200);

      const { rows } = await database.query<{ file: string }>(
        `
          select metadata->>'file' as file from system_audit_events
          where event = 'envelope_file_downloaded'
            and metadata->>'envelopeId' = $1
        `,
        [envelopeId],
      );

      expect(rows).toEqual([{ file: "original, version 1" }]);
    });

    await test.step("the signer gets the new document, nothing of the earlier one, and signs", async () => {
      const invitation = await waitForEmail({
        template: "signing_invitation",
        to: signerEmail,
      });
      const signerContext = await browser.newContext({ viewport: DESKTOP });
      const signerPage = await signerContext.newPage();

      const link = extractLink(invitation.text, "/sign/");

      await signerPage.goto(link);

      const consent = signerPage.getByRole("dialog", {
        name: "Before you sign",
      });

      await expect(consent).toBeVisible();
      expect(await signerPage.content()).not.toContain("wrong.pdf");
      expect((await signerPage.request.get(earlierUrl)).status()).toBe(401);
      await consent
        .getByRole("checkbox", {
          name: "I agree to use electronic records and signatures",
        })
        .check();
      await consent.getByRole("button", { name: "Agree and continue" }).click();
      await expect(consent).toBeHidden();

      const token = /\/sign\/([^/?#]+)/.exec(link)![1]!;
      const served = await signerPage.request.get(
        `/api/signing/${token}/document`,
      );

      expect(served.status()).toBe(200);
      expect(
        (await served.body()).equals(
          await readFile(testInfo.outputPath("right.pdf")),
        ),
      ).toBe(true);
      await signerPage
        .getByRole("button", { exact: true, name: "Signature" })
        .click();
      await signerPage
        .getByRole("dialog", { name: "Add your signature" })
        .getByRole("button", { name: "Apply signature" })
        .click();
      await signerPage.getByRole("button", { name: "Finish" }).click();
      await signerPage
        .getByRole("dialog", { name: "Finish signing?" })
        .getByRole("button", { name: "Finish signing" })
        .click();
      await expect(signerPage).toHaveURL(/\/sign\/[^/]+\/done/);
      await signerContext.close();

      const { rows } = await database.query<{ status: string }>(
        `select status from envelopes where id = $1`,
        [envelopeId],
      );

      expect(rows).toEqual([{ status: "completed" }]);
    });
  } finally {
    await database.end();
    await context.close();
  }
});
