import { test } from "node:test";
import assert from "node:assert/strict";
import { readSop, sopRulesSummary, verifySopFacts } from "../src/sop.js";

test("the actual SOP PDF is readable and matches verified refund facts", async () => {
  const sop = await readSop();
  assert.ok(sop.text.length > 100);
  assert.match(sop.text, /within 7 days/i);
  assert.match(sop.text, /show the bill/i);
  assert.match(sop.text, /opened/i);
  assert.match(sop.text, /above\s*₹?\s*500/i);
  assert.deepEqual(verifySopFacts(sop.text), []);
});

test("concise rules summary reflects the SOP threshold", () => {
  const summary = sopRulesSummary();
  assert.match(summary, /within 7 days/);
  assert.match(summary, /Rs\.500/);
  assert.match(summary, /ASK MANAGER/);
});
