import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRedactor } from "./env.ts";

const TOKEN = "ghs_AbCdEf0123456789xyzTOKEN";

test("an env value that is a whole Basic header also hides the bare token and the base64 credential", () => {
  const credential = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  const redact = makeRedactor({ GIT_CONFIG_VALUE_0: `Authorization: Basic ${credential}` });
  for (const leak of [TOKEN, credential, `fatal: bad token ${TOKEN} sent`, `remote said ${Buffer.from(TOKEN).toString("base64")}`]) {
    assert.ok(!redact(leak).includes(TOKEN) && !redact(leak).includes(credential), leak);
  }
  assert.ok(!redact(`x-access-token:${TOKEN}`).includes(TOKEN));
});

test("an env value that is a whole Bearer header hides the bare token", () => {
  const redact = makeRedactor({ GIT_CONFIG_VALUE_0: `Authorization: Bearer ${TOKEN}` });
  assert.ok(!redact(`error ${TOKEN}`).includes(TOKEN));
  assert.ok(!redact(`error ${Buffer.from(TOKEN).toString("base64")}`).includes(Buffer.from(TOKEN).toString("base64")));
});

test("a header value with trailing whitespace, or the token scheme, still hides the bare token", () => {
  for (const value of [`Authorization: Bearer ${TOKEN}  \n`, `Authorization: token ${TOKEN}`, `Authorization: Token ${TOKEN} `]) {
    const redact = makeRedactor({ GIT_CONFIG_VALUE_0: value });
    assert.ok(!redact(`error ${TOKEN}`).includes(TOKEN), JSON.stringify(value));
  }
});

test("text without a secret is left alone", () => {
  const redact = makeRedactor({ GIT_CONFIG_VALUE_0: `Authorization: Bearer ${TOKEN}` });
  assert.equal(redact("fatal: repository not found"), "fatal: repository not found");
});
