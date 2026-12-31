import assert from "node:assert/strict";
import { test } from "node:test";

import { getFieldTextMaxSize } from "./field-text-size.ts";

test("FIELD_TEXT_MAX_SIZE is a size in points, or ignored", () => {
  const read = (value: string) =>
    getFieldTextMaxSize({ FIELD_TEXT_MAX_SIZE: value });

  assert.equal(getFieldTextMaxSize({}), null);
  assert.equal(read("10"), 10);
  assert.equal(read(" 9.5 "), 9.5);

  for (const value of ["", "large", "10pt", "2", "-10", "Infinity"]) {
    assert.equal(read(value), null, value);
  }
});
