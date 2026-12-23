import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAssessment,
  decideRefund,
  extractFacts,
  type RefundFacts,
} from "../src/rules.js";

const valid: RefundFacts = {
  daysSincePurchase: 3,
  hasBill: true,
  isOpened: false,
  amountINR: 500,
  paymentMethod: "cash",
};

test("1. opened item is rejected under rule 3", () => {
  const result = decideRefund({ ...valid, isOpened: true, amountINR: 400 });
  assert.equal(result.decision, "REJECT");
  assert.match(result.reasons.join(" "), /Rule 3/);
});

test("2. no bill is rejected under rule 2", () => {
  const result = decideRefund({ ...valid, hasBill: false });
  assert.equal(result.decision, "REJECT");
  assert.match(result.reasons.join(" "), /Rule 2/);
});

test("3. purchase outside the 7-day period is rejected under rule 1", () => {
  assert.equal(decideRefund({ ...valid, daysSincePurchase: 7 }).decision, "APPROVE");
  const result = decideRefund({ ...valid, daysSincePurchase: 8 });
  assert.equal(result.decision, "REJECT");
  assert.match(result.reasons.join(" "), /Rule 1/);
});

test("4. exactly Rs.500 is approved, not sent to manager", () => {
  const result = decideRefund({ ...valid, amountINR: 500 });
  assert.equal(result.decision, "APPROVE");
});

test("5. Rs.501 requires manager approval", () => {
  const result = decideRefund({ ...valid, amountINR: 501 });
  assert.equal(result.decision, "ASK_MANAGER");
  assert.match(result.reasons.join(" "), /above/);
});

test("6. Rs.800 requires manager approval", () => {
  assert.equal(decideRefund({ ...valid, amountINR: 800 }).decision, "ASK_MANAGER");
});

test("7. several details in one message are extracted", () => {
  const facts = extractFacts(
    "I bought coffee 3 days ago, have the bill, it is unopened, and it cost Rs.800 by cash."
  );
  assert.equal(facts.daysSincePurchase, 3);
  assert.equal(facts.hasBill, true);
  assert.equal(facts.isOpened, false);
  assert.equal(facts.amountINR, 800);
  assert.equal(facts.paymentMethod, "cash");
  assert.equal(decideRefund(facts).decision, "ASK_MANAGER");
});

test("8. details across multiple messages are remembered", () => {
  let facts: RefundFacts = {};
  facts = extractFacts("I bought this 2 days ago.", facts);
  facts = extractFacts("Yes, I have the bill.", facts);
  facts = extractFacts("It is unopened.", facts);
  facts = extractFacts("It cost ₹500.", facts);
  assert.deepEqual(facts, {
    daysSincePurchase: 2,
    hasBill: true,
    isOpened: false,
    amountINR: 500,
  });
  assert.equal(decideRefund(facts).decision, "APPROVE");
});

test("9. follow-up uses earlier context and updates only the changed fact", () => {
  const facts = extractFacts("Bought 2 days ago, have bill, unopened, cost ₹400.", {
    daysSincePurchase: 2,
    hasBill: true,
    isOpened: false,
    amountINR: 400,
  });
  const followUp = extractFacts("What if I lost the bill?", facts);
  assert.equal(followUp.daysSincePurchase, 2);
  assert.equal(followUp.isOpened, false);
  assert.equal(followUp.amountINR, 400);
  assert.equal(followUp.hasBill, false);
  assert.equal(decideRefund(followUp).decision, "REJECT");
});

test("10. missing details never produce an invented decision", () => {
  const result = decideRefund({ daysSincePurchase: 2, hasBill: true });
  assert.equal(result.decision, "INSUFFICIENT_INFO");
  assert.deepEqual(result.missing, ["item condition", "refund amount"]);
});

test("11. assessment labels unknown details and is not a completed refund", () => {
  const assessment = buildAssessment({ daysSincePurchase: 2, hasBill: true });
  assert.match(assessment.text, /Item condition: Unknown/);
  assert.match(assessment.text, /Refund amount: Unknown/);
  assert.match(assessment.text, /INSUFFICIENT INFORMATION/);
  assert.match(assessment.text, /no refund has been processed/i);

  const manager = buildAssessment({ ...valid, amountINR: 800 });
  assert.match(manager.text, /MANAGER REVIEW REQUIRED/);
  assert.match(manager.text, /Rs\.800/);
});

test("Hinglish keywords are understood", () => {
  const facts = extractFacts("Bill hai, 3 din pehle kharida, unopened, ₹800 UPI se diya tha.");
  assert.equal(facts.hasBill, true);
  assert.equal(facts.daysSincePurchase, 3);
  assert.equal(facts.isOpened, false);
  assert.equal(facts.amountINR, 800);
  assert.equal(facts.paymentMethod, "upi");
});
