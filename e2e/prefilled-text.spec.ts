import { expect, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";

// The setup project (admin.setup.ts) creates the administrator.

const SIGNER_EMAIL = "perry.prefill@example.com";

test("the sender fills in text fields, and the signer changes only the one that is not locked", async ({
  browser,
  page,
}, testInfo) => {
  await test.step("the sender prefills two text fields and locks one", async () => {
    await signInAsAdministrator(page);
    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("Prefilled text");
    await page
      .getByLabel("Upload PDF")
      .setInputFiles(await writeSamplePdf(testInfo.outputPath("prefill.pdf")));
    await page.getByRole("button", { name: "Next ->" }).click();
    await page.getByLabel("Signer 1 name").fill("Perry Prefill");
    await page.getByLabel("Signer 1 email").fill(SIGNER_EMAIL);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);

    const settings = page.getByRole("region", { name: "Field settings" });
    const lock = settings.getByLabel("The signer can't change it");
    const saved = () => expect(page.getByRole("status")).toHaveText("Saved");
    const place = async (tool: string, y: number) => {
      await page.getByRole("button", { exact: true, name: tool }).click();

      const target = page.getByLabel(`Place ${tool} on page 1`);
      const box = (await target.boundingBox())!;

      await target.click({
        position: { x: box.width * 0.3, y: box.height * y },
      });
      await saved();
    };

    await place("Signature", 0.75);
    await place("Text", 0.3);
    await settings.getByLabel("Label", { exact: true }).fill("Company name");
    // Nothing to lock before there is text.
    await expect(lock).toBeDisabled();
    await settings.getByLabel("Prefilled text").fill("Acme Ltd");
    await lock.check();
    await saved();
    await place("Text", 0.5);
    await settings.getByLabel("Label", { exact: true }).fill("Term");
    await settings.getByLabel("Prefilled text").fill("2 years");
    await saved();

    // The draft keeps them.
    await page.reload();
    await page
      .getByRole("button", { exact: true, name: "Perry Prefill · Acme Ltd" })
      .click();
    await expect(settings.getByLabel("Prefilled text")).toHaveValue("Acme Ltd");
    await expect(lock).toBeChecked();

    await page.getByRole("button", { name: "Next →" }).click();
    await page.getByRole("button", { name: "Send envelope" }).click();

    const confirmation = page.getByRole("dialog", {
      name: "Send this envelope?",
    });

    await confirmation.getByRole("checkbox").check();
    await confirmation.getByRole("button", { name: "Send now" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+$/);
  });

  await test.step("the signer changes the term and signs", async () => {
    const invitation = await waitForEmail({
      template: "signing_invitation",
      to: SIGNER_EMAIL,
    });
    const context = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const signer = await context.newPage();

    await signer.goto(extractLink(invitation.text, "/sign/"));

    const consent = signer.getByRole("dialog", { name: "Before you sign" });

    await consent
      .getByRole("checkbox", {
        name: "I agree to use electronic records and signatures",
      })
      .check();
    await consent.getByRole("button", { name: "Agree and continue" }).click();
    await expect(consent).toBeHidden();

    const locked = signer.getByRole("textbox", {
      name: "Company name (filled in by the sender, cannot be changed)",
    });
    const term = signer.getByRole("textbox", { name: "Term" });

    await expect(locked).toHaveText("Acme Ltd");
    await expect(locked).toHaveAttribute("aria-readonly", "true");

    // On a phone the box is a few pixels tall, and all of the text is in it.
    await signer.setViewportSize({ height: 640, width: 320 });
    await expect
      .poll(() =>
        locked.evaluate((box) => [
          box.getBoundingClientRect().height < 20,
          box.scrollWidth - box.clientWidth,
          box.scrollHeight - box.clientHeight,
        ]),
      )
      .toEqual([true, 0, 0]);
    await signer.setViewportSize({ height: 900, width: 1440 });
    await expect(term).toHaveValue("2 years");
    // The list of fields calls them by their labels.
    await expect(signer.getByText("Term · Page 1")).toBeVisible();
    await term.fill("3 years");
    await signer
      .getByRole("button", { exact: true, name: "Signature" })
      .click();
    await signer
      .getByRole("dialog", { name: "Add your signature" })
      .getByRole("button", { name: "Apply signature" })
      .click();
    await signer.getByRole("button", { exact: true, name: "Finish" }).click();
    await signer
      .getByRole("dialog", { name: "Finish signing?" })
      .getByRole("button", { name: "Finish signing" })
      .click();
    await expect(signer).toHaveURL(/\/sign\/[^/]+\/done/);
    await context.close();
  });
});
