import { type Browser, expect, type Page, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";

// The sender changes who gets a copy while the document is out for signature.
// admin.setup.ts sets up the install first.

const PHONE = { height: 844, width: 390 };

async function sendForSignature(
  page: Page,
  signer: { email: string; name: string },
  pdfPath: string,
) {
  await page.goto("/envelopes/new");
  await page.getByLabel("Envelope title").fill("NDA with late copies");
  await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
  await page.getByRole("button", { name: "Next ->" }).click();
  await page.getByLabel("Signer 1 name").fill(signer.name);
  await page.getByLabel("Signer 1 email").fill(signer.email);
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/prepare$/);
  await page.getByRole("button", { exact: true, name: "Signature" }).click();

  const target = page.getByLabel("Place Signature on page 1");
  const box = (await target.boundingBox())!;

  await target.click({ position: { x: box.width * 0.3, y: box.height * 0.6 } });
  await expect(page.getByRole("status")).toHaveText("Saved");
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/review$/);
  await page.getByRole("button", { name: "Send envelope" }).click();

  const confirmation = page.getByRole("dialog", {
    name: "Send this envelope?",
  });

  await confirmation.getByRole("checkbox").check();
  await confirmation.getByRole("button", { name: "Send now" }).click();
  await expect(page).toHaveURL(/\/envelopes\/[^/]+$/);
}

async function signFromInvitation(browser: Browser, email: string) {
  const invitation = await waitForEmail({
    template: "signing_invitation",
    to: email,
  });
  const context = await browser.newContext({
    viewport: { height: 900, width: 1440 },
  });
  const page = await context.newPage();

  await page.goto(extractLink(invitation.text, "/sign/"));

  const consent = page.getByRole("dialog", { name: "Before you sign" });

  await consent
    .getByRole("checkbox", {
      name: "I agree to use electronic records and signatures",
    })
    .check();
  await consent.getByRole("button", { name: "Agree and continue" }).click();
  await page.getByRole("button", { exact: true, name: "Signature" }).click();
  await page
    .getByRole("dialog", { name: "Add your signature" })
    .getByRole("button", { name: "Apply signature" })
    .click();
  await page.getByRole("button", { name: "Finish" }).click();
  await page
    .getByRole("dialog", { name: "Finish signing?" })
    .getByRole("button", { name: "Finish signing" })
    .click();
  await expect(page).toHaveURL(/\/sign\/[^/]+\/done/);
  await context.close();
}

test("the sender adds, corrects and removes who gets a copy after sending", async ({
  browser,
  page,
}, testInfo) => {
  const runId = String(Date.now());
  const address = (name: string) => `${name}+${runId}@example.com`;
  const add = page.getByRole("button", { name: "Add someone who gets a copy" });
  const adding = page.getByRole("dialog", {
    name: "Add someone who gets a copy",
  });

  await signInAsAdministrator(page);
  await sendForSignature(
    page,
    { email: address("sasha.signer"), name: "Sasha Signer" },
    await writeSamplePdf(testInfo.outputPath("nda.pdf")),
  );

  await test.step("someone is added on a phone, with the keyboard alone", async () => {
    await page.setViewportSize(PHONE);
    await expect(page.getByText("Nobody yet.")).toBeVisible();
    await add.focus();
    await page.keyboard.press("Enter");
    await expect(adding.getByLabel("Name")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(adding.getByRole("alert")).toHaveText(
      "Enter their name, up to 120 characters.",
    );
    await adding.getByLabel("Name").focus();
    await page.keyboard.type("Cam Copy");
    await page.keyboard.press("Tab");
    await page.keyboard.type(address("sasha.signer"));
    await page.keyboard.press("Enter");

    // The signer gets the finished document already.
    await expect(adding.getByRole("alert")).toHaveText(
      "This address is already a signer or a copy recipient.",
    );
    await page.screenshot({ path: testInfo.outputPath("phone-dialog.png") });
    await adding.getByLabel("Email").fill(address("cam.typo"));
    await page.keyboard.press("Enter");
    await expect(adding).toBeHidden();
    await expect(
      page.getByText(address("cam.typo"), { exact: true }),
    ).toBeVisible();

    // Nothing reaches past the side of the screen, and each button is big
    // enough for a thumb.
    expect(
      await page.evaluate(() => {
        const width = document.documentElement.clientWidth;

        return document.documentElement.scrollWidth <= width
          ? []
          : [...document.querySelectorAll("body *")]
              .filter((item) => item.scrollWidth > item.clientWidth + 1)
              .map((item) => `${item.className}: ${item.textContent}`);
      }),
    ).toEqual([]);

    for (const name of [/^Change Cam Copy/, /^Remove Cam Copy/]) {
      const box = await page.getByRole("button", { name }).boundingBox();

      expect(box!.height).toBeGreaterThanOrEqual(44);
    }

    await add.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("phone-list.png") });
  });

  await test.step("the address is corrected, and a second person comes and goes", async () => {
    await page.setViewportSize({ height: 900, width: 1440 });
    await page.getByRole("button", { name: /^Change Cam Copy/ }).click();

    const correcting = page.getByRole("dialog", {
      name: "Correct who gets a copy",
    });

    await expect(correcting.getByLabel("Name")).toHaveValue("Cam Copy");
    await correcting.getByLabel("Email").fill(address("cam.copy"));
    await correcting.getByRole("button", { name: "Save" }).click();
    await expect(
      page.getByText(address("cam.copy"), { exact: true }),
    ).toBeVisible();

    await add.click();
    await adding.getByLabel("Name").fill("Dana Dropped");
    await adding.getByLabel("Email").fill(address("dana.dropped"));
    await adding.getByRole("button", { exact: true, name: "Add" }).click();
    await page.getByRole("button", { name: /^Remove Dana Dropped/ }).click();

    const removing = page.getByRole("dialog", { name: "Remove Dana Dropped?" });

    await page.screenshot({ path: testInfo.outputPath("remove.png") });
    await removing.getByRole("button", { name: "Remove" }).click();
    await expect(removing).toBeHidden();
    await expect(
      page.getByRole("button", { name: /^Remove Dana Dropped/ }),
    ).toHaveCount(0);

    // The timeline says all of it.
    for (const line of [
      `Copy recipient added: Cam Copy <${address("cam.typo")}>`,
      `Copy recipient corrected from Cam Copy <${address("cam.typo")}> to Cam Copy <${address("cam.copy")}>`,
      `Copy recipient added: Dana Dropped <${address("dana.dropped")}>`,
      `Copy recipient removed: Dana Dropped <${address("dana.dropped")}>`,
    ]) {
      await expect(page.getByText(line, { exact: true })).toBeVisible();
    }

    await page.screenshot({
      fullPage: true,
      path: testInfo.outputPath("page.png"),
    });
  });

  await test.step("someone who is not signed in cannot change it", async () => {
    const stranger = await browser.newContext();
    const url = `${new URL(page.url()).pathname.replace("/envelopes/", "/api/envelopes/")}/copy-recipients`;
    const answer = await stranger.request.post(url, {
      data: { email: address("eve"), name: "Eve" },
    });

    expect(answer.status()).toBe(401);
    await stranger.close();
  });

  await test.step("once signed, the right people get it, and nothing can be changed", async () => {
    await signFromInvitation(browser, address("sasha.signer"));

    const copy = await waitForEmail({
      template: "completion_notification",
      to: address("cam.copy"),
    });

    expect(copy.attachments?.length).toBe(2);

    for (const name of ["cam.typo", "dana.dropped"]) {
      await expect(
        waitForEmail(
          { template: "completion_notification", to: address(name) },
          1_500,
        ),
      ).rejects.toThrow(/No "/);
    }

    await page.reload();
    await expect(page.getByText(address("cam.copy")).first()).toBeVisible();
    await expect(add).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /^Change Cam Copy/ }),
    ).toHaveCount(0);
  });
});
