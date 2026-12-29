import assert from "node:assert/strict";
import { test } from "node:test";

import { createDownloadResponse } from "./download-response.ts";
import { downloadRequestSchema } from "./schemas/envelope.ts";

const download = {
  body: new TextEncoder().encode("%PDF-1.7 test"),
  contentLength: 13,
  contentType: "application/pdf",
  envelopeId: "env_1",
  fileName: "Agreement-signed.pdf",
  fileType: "signed" as const,
  key: "envelopes/env_1/signed.pdf",
};

test("a download is served as an attachment by default", async () => {
  const response = await createDownloadResponse(download);

  assert.match(
    response.headers.get("content-disposition") ?? "",
    /^attachment; filename="Agreement-signed\.pdf"/,
  );
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("a view is served inline so the browser opens it in a tab", async () => {
  const response = await createDownloadResponse(download, {
    disposition: "inline",
  });

  assert.match(
    response.headers.get("content-disposition") ?? "",
    /^inline; filename="Agreement-signed\.pdf"/,
  );
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("content-type"), "application/pdf");
});

test("the download request only treats view=1 as viewing", () => {
  assert.equal(downloadRequestSchema.parse({ type: "signed" }).view, false);
  assert.equal(
    downloadRequestSchema.parse({ type: "signed", view: "0" }).view,
    false,
  );
  assert.equal(
    downloadRequestSchema.parse({ type: "evidence", view: "1" }).view,
    true,
  );
  assert.throws(() =>
    downloadRequestSchema.parse({ type: "signed", view: "yes" }),
  );
});
