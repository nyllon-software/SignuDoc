import assert from "node:assert/strict";
import test from "node:test";

import { reasonSchema } from "./reason.ts";

test("a reason is one line that the database takes", () => {
  assert.equal(
    reasonSchema.parse("  Wrong address.\r\nAnd a wrong\u0000 date \ud83d "),
    "Wrong address. And a wrong date \ufffd",
  );
  assert.equal(reasonSchema.parse("Neue Straße 🙂"), "Neue Straße 🙂");
  assert.equal(reasonSchema.parse("x".repeat(500)).length, 500);

  for (const typed of ["", " \n\u0000 ", "x".repeat(501), undefined]) {
    assert.equal(reasonSchema.safeParse(typed).success, false);
  }
});
