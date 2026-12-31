import assert from "node:assert/strict";
import test from "node:test";

import { describePageProblem } from "./pages.ts";

const a4 = (pageNumber: number, widthPt = 595.28, heightPt = 841.89) => ({
  heightPt,
  pageNumber,
  widthPt,
});

test("fields can stay on a page that is there and as large as before", () => {
  assert.equal(describePageProblem([a4(2)], [a4(1), a4(2), a4(3)]), null);
  assert.equal(describePageProblem([a4(1)], [a4(1, 595, 842)]), null);
  // The other pages have no fields.
  assert.equal(describePageProblem([a4(2)], [a4(1, 300, 300), a4(2)]), null);
  assert.equal(describePageProblem([], [a4(1, 300, 300)]), null);
});

test("they cannot on one that is gone, of another size, or turned", () => {
  assert.equal(
    describePageProblem([a4(1), a4(3)], [a4(1), a4(2)]),
    "Page 3 has a field, and the new PDF has only 2 pages.",
  );
  assert.match(describePageProblem([a4(2)], [a4(1)]) ?? "", /only 1 page\./);
  assert.match(
    describePageProblem([a4(1)], [a4(1, 612, 792)]) ?? "",
    /Page 1 of the new PDF has another size/,
  );
  assert.match(
    describePageProblem([a4(1)], [a4(1, 841.89, 595.28)]) ?? "",
    /another size/,
  );
});
