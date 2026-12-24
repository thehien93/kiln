import assert from "node:assert/strict";
import { test } from "node:test";
import { breakerGate } from "./gate.ts";

test("closed lets the task go", () => assert.deepEqual(breakerGate({ status: "closed" }), { allow: true }));
test("open stops it", () => assert.deepEqual(breakerGate({ status: "open" }), { allow: false, reason: "breaker-open" }));
test("undecided stops it, with its own reason", () => assert.deepEqual(breakerGate({ status: "undecided" }), { allow: false, reason: "breaker-undecided" }));
test("an unknown status stops it", () => assert.deepEqual(breakerGate({ status: "maybe" }), { allow: false, reason: "breaker-unknown" }));
