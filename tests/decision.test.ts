import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DECISION_MARKER,
  DecisionStreamSplitter,
  isValidEmail,
  parseAssistantReply,
  resolveDecision,
} from "../src/decision.js";

const facts = {
  daysSincePurchase: 3,
  hasBill: true,
  isOpened: false,
  amountINR: 400,
  paymentMethod: "cash" as const,
};

test("parseAssistantReply separates human text from decision JSON", () => {
  const reply =
    "Rules 1-3 passed. APPROVE.\n" +
    `${DECISION_MARKER}{"decision":"APPROVE","facts":${JSON.stringify(facts)},"reasons":["Rules 1-3 passed."]}`;
  const parsed = parseAssistantReply(reply);
  assert.equal(parsed.displayText, "Rules 1-3 passed. APPROVE.");
  assert.equal(parsed.malformedJson, false);
  assert.equal(parsed.decision?.decision, "APPROVE");
  assert.deepEqual(parsed.decision?.facts, facts);
  assert.deepEqual(parsed.decision?.reasons, ["Rules 1-3 passed."]);
});

test("parseAssistantReply normalizes decision names and tolerates code fences", () => {
  const parsed = parseAssistantReply(
    `${DECISION_MARKER}\n\`\`\`json\n{"decision":"Ask Manager","facts":{},"reasons":["Above limit"]}\n\`\`\``
  );
  assert.equal(parsed.decision?.decision, "ASK_MANAGER");
  assert.deepEqual(parsed.decision?.reasons, ["Above limit"]);
  assert.equal(parseAssistantReply(`${DECISION_MARKER}{bad json`).malformedJson, true);
  assert.equal(parseAssistantReply("plain answer").decision, null);
});

test("DecisionStreamSplitter streams reply text and hides split decision JSON", () => {
  const splitter = new DecisionStreamSplitter();
  const emitted: string[] = [];
  const full =
    "Your refund is approved. " +
    `${DECISION_MARKER}{"decision":"APPROVE","facts":{}}`;
  // Split the marker across several chunks.
  for (const piece of full.match(/.{1,7}/g) ?? []) {
    const visible = splitter.push(piece);
    if (visible) emitted.push(visible);
  }
  const tail = splitter.finish();
  if (tail) emitted.push(tail);
  const streamed = emitted.join("");
  assert.match(streamed, /Your refund is approved\./);
  assert.doesNotMatch(streamed, /DECISION_JSON/);
  assert.doesNotMatch(streamed, /APPROVE/);
  // Genuine incremental output: more than one chunk reached the client.
  assert.ok(emitted.length > 1);
});

test("resolveDecision enforces the SOP and blocks incomplete facts", () => {
  assert.equal(
    resolveDecision({ decision: "APPROVE", facts, reasons: [] }, facts).decision,
    "APPROVE"
  );
  // AI cannot override the SOP with an invented decision.
  assert.equal(
    resolveDecision({ decision: "APPROVE", facts, reasons: [] }, { ...facts, amountINR: 800 }).decision,
    "ASK_MANAGER"
  );
  assert.equal(resolveDecision(null, facts).malformed, true);
  assert.equal(
    resolveDecision({ decision: "APPROVE", facts, reasons: [] }, { daysSincePurchase: 2 }).decision,
    "NONE"
  );
});

test("isValidEmail rejects malformed addresses", () => {
  assert.equal(isValidEmail("customer@example.com"), true);
  assert.equal(isValidEmail("  user.name+tag@sub.example.co.in "), true);
  assert.equal(isValidEmail("not-an-email"), false);
  assert.equal(isValidEmail("a@b"), false);
  assert.equal(isValidEmail("a@b.com\nBcc: x@y.com"), false);
});
