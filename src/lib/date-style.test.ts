import assert from "node:assert/strict";
import { test } from "node:test";

import { isTimeZone, type DateStyle } from "./date-style.ts";
import { formatDeadline } from "./envelope-deadline.ts";
import { formatLocalTime } from "./local-time.ts";
import { buildDeadlineLine } from "./services/signing-invitation-email.ts";
import { formatSigningDate } from "./signing-date.ts";

const sydney: DateStyle = { order: "day_first", timeZone: "Australia/Sydney" };
const seconds = (iso: string) => Date.parse(iso) / 1000;

test("a deadline follows the organization's date order and time zone", () => {
  assert.equal(
    formatDeadline(seconds("2027-01-28T01:59:00Z"), sydney),
    "28 January 2027 at 12:59 pm AEDT",
  );
  // Outside daylight saving, and already the next day in Sydney.
  assert.equal(
    buildDeadlineLine(seconds("2027-06-30T20:00:00Z"), sydney),
    "This request expires on 1 July 2027 at 6:00 am AEST.",
  );
});

test("a date field stamps the day first when the organization does", () => {
  const moment = Date.parse("2026-12-29T03:28:00Z");

  assert.equal(formatSigningDate(moment, -660), "December 29, 2026");
  assert.equal(
    formatSigningDate(moment, -660, "date", "day_first"),
    "29 December 2026",
  );
  assert.equal(
    formatSigningDate(moment, -660, "date_time", "day_first"),
    "29 December 2026, 2:28 PM (UTC+11:00)",
  );
});

test("a time on a page keeps the reader's zone and takes the order", () => {
  assert.equal(
    formatLocalTime(
      seconds("2026-12-29T03:28:00Z"),
      "date",
      "Australia/Sydney",
      "day_first",
    ),
    "29 December 2026",
  );
});

test("a time zone is a place's name, not an offset", () => {
  assert.equal(isTimeZone("Australia/Sydney"), true);
  assert.equal(isTimeZone("UTC"), true);
  assert.equal(isTimeZone("+10:00"), false);
  assert.equal(isTimeZone("Sydney"), false);
  assert.equal(isTimeZone(""), false);
});
