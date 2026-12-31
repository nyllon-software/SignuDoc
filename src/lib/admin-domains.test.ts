import assert from "node:assert/strict";
import test from "node:test";

import {
  emailDomain,
  isAdminDomainEmail,
  readAdminEmailDomains,
} from "./admin-domains.ts";

test("ADMIN_EMAIL_DOMAINS is a list of domains, however it is typed", () => {
  assert.deepEqual(readAdminEmailDomains({}), []);
  assert.deepEqual(readAdminEmailDomains({ ADMIN_EMAIL_DOMAINS: "  " }), []);
  assert.deepEqual(
    readAdminEmailDomains({ ADMIN_EMAIL_DOMAINS: "Example.Com" }),
    ["example.com"],
  );
  assert.deepEqual(
    readAdminEmailDomains({
      ADMIN_EMAIL_DOMAINS: "@example.com, example.org  example.org",
    }),
    ["example.com", "example.org"],
  );
});

test("an entry that is not a domain is left out, so it cannot widen the rule", () => {
  assert.deepEqual(
    readAdminEmailDomains({
      ADMIN_EMAIL_DOMAINS:
        "*, finance, .finance, -bad.example, a@b.example, ok.example",
    }),
    ["ok.example"],
  );
});

test("an address is at a domain only when the domain is the same", () => {
  const domains = ["example.com"];

  assert.equal(isAdminDomainEmail("ada@example.com", domains), true);
  assert.equal(isAdminDomainEmail("Ada@EXAMPLE.Com", domains), true);
  assert.equal(isAdminDomainEmail("ada@sub.example.com", domains), false);
  assert.equal(
    isAdminDomainEmail("ada@example.com.example.net", domains),
    false,
  );
  assert.equal(isAdminDomainEmail("ada@notexample.com", domains), false);
  assert.equal(isAdminDomainEmail("example.com@example.net", domains), false);
  assert.equal(isAdminDomainEmail("ada", domains), false);
  assert.equal(isAdminDomainEmail("ada@example.com", []), false);
});

test("the domain of an address is what follows its last @", () => {
  assert.equal(emailDomain("ada@example.com"), "example.com");
  assert.equal(emailDomain('"a@b"@Example.com'), "example.com");
  assert.equal(emailDomain("ada@"), null);
  assert.equal(emailDomain("@example.com"), null);
  assert.equal(emailDomain("ada"), null);
});
