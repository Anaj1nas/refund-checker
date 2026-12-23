import { SOP_FACTS } from "./sop.js";

export type PaymentMethod = "cash" | "upi";
export type RefundFacts = {
  daysSincePurchase?: number;
  hasBill?: boolean;
  isOpened?: boolean;
  amountINR?: number;
  paymentMethod?: PaymentMethod;
};

export type Decision = "APPROVE" | "REJECT" | "ASK_MANAGER" | "INSUFFICIENT_INFO";

export type Assessment = {
  decision: Decision;
  reasons: string[];
  missing: string[];
  text: string;
};

const FIELD_LABELS: Record<keyof RefundFacts, string> = {
  daysSincePurchase: "days since purchase",
  hasBill: "bill availability",
  isOpened: "item condition",
  amountINR: "refund amount",
  paymentMethod: "original payment method",
};

const REQUIRED_FIELDS: (keyof RefundFacts)[] = [
  "daysSincePurchase",
  "hasBill",
  "isOpened",
  "amountINR",
];

export function formatINR(amount: number): string {
  const formatted = Number.isInteger(amount)
    ? amount.toLocaleString("en-IN")
    : amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `Rs.${formatted}`;
}

export function missingRequiredFacts(facts: RefundFacts): string[] {
  return REQUIRED_FIELDS.filter((field) => facts[field] === undefined).map(
    (field) => FIELD_LABELS[field]
  );
}

/** Pure SOP decision. Never invents missing details. */
export function decideRefund(facts: RefundFacts): Assessment {
  const missing = missingRequiredFacts(facts);
  if (missing.length > 0) {
    return {
      decision: "INSUFFICIENT_INFO",
      reasons: [
        `I still need: ${missing.join(", ")}. I cannot confirm a refund decision from the SOP yet.`,
      ],
      missing,
      text: "",
    };
  }

  const days = facts.daysSincePurchase as number;
  const hasBill = facts.hasBill as boolean;
  const isOpened = facts.isOpened as boolean;
  const amount = facts.amountINR as number;
  const failures: string[] = [];

  if (days > SOP_FACTS.maxDays) {
    failures.push(`Rule 1 failed: refund is only allowed within ${SOP_FACTS.maxDays} days (${days} days reported).`);
  }
  if (!hasBill) {
    failures.push("Rule 2 failed: the customer must show the bill.");
  }
  if (isOpened) {
    failures.push("Rule 3 failed: opened food or drink gets no refund.");
  }

  let decision: Decision;
  let reasons: string[];
  if (failures.length > 0) {
    decision = "REJECT";
    reasons = failures;
  } else if (amount > SOP_FACTS.managerThresholdINR) {
    decision = "ASK_MANAGER";
    reasons = [
      `Rules 1-3 passed, but ${formatINR(amount)} is above the ` +
        `${formatINR(SOP_FACTS.managerThresholdINR)} approval limit.`,
    ];
  } else {
    decision = "APPROVE";
    reasons = [
      `Rules 1-3 passed and ${formatINR(amount)} is not above ` +
        `${formatINR(SOP_FACTS.managerThresholdINR)}.`,
    ];
  }
  return { decision, reasons, missing: [], text: "" };
}

function show(value: string | number | boolean | undefined): string {
  if (value === undefined) return "Unknown";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number" && value >= 0 && value <= SOP_FACTS.maxDays && value === 0) {
    return "0 days ago (today)";
  }
  if (typeof value === "number" && Number.isInteger(value)) return `${value} days ago`;
  return String(value);
}

/** Structured, SOP-grounded assessment. It is a recommendation, not a paid refund. */
export function buildAssessment(facts: RefundFacts): Assessment {
  const result = decideRefund(facts);
  const lines = [
    "================================",
    "CHAI CORNER CAFE",
    "REFUND ASSESSMENT",
    "================================",
    "",
    `Purchase date: ${show(facts.daysSincePurchase)}`,
    `Bill available: ${show(facts.hasBill)}`,
    `Item condition: ${show(facts.isOpened === undefined ? undefined : facts.isOpened ? "Opened" : "Unopened")}`,
    `Refund amount: ${facts.amountINR === undefined ? "Unknown" : formatINR(facts.amountINR)}`,
    `Original payment method: ${facts.paymentMethod ? facts.paymentMethod.toUpperCase() : "Unknown"}`,
    "",
    `Decision: ${
      result.decision === "INSUFFICIENT_INFO"
        ? "INSUFFICIENT INFORMATION"
        : result.decision === "ASK_MANAGER"
          ? "MANAGER REVIEW REQUIRED"
          : result.decision
    }`,
    "",
    "Reason:",
    ...result.reasons.map((reason) => `  - ${reason}`),
  ];

  if (result.decision === "INSUFFICIENT_INFO") {
    lines.push("", "Missing information:", ...result.missing.map((item) => `  - ${item}`));
  }

  if (result.decision === "ASK_MANAGER" || result.decision === "INSUFFICIENT_INFO") {
    lines.push("", "Next step:", "  Please contact the cafe manager. This is a recommendation only; no refund has been processed.");
  } else if (result.decision === "REJECT") {
    lines.push("", "Next step:", "  No refund will be processed under the SOP. Please contact the manager if you disagree.");
  } else {
    lines.push(
      "",
      "Next step:",
      facts.paymentMethod
        ? `  If approved by staff, refund goes back via ${facts.paymentMethod.toUpperCase()} (same way the customer paid). No money has been returned yet.`
        : "  The SOP says refunds are paid back the same way the customer paid (cash or UPI). No money has been returned yet."
    );
  }

  lines.push("================================");
  return { ...result, text: lines.join("\n") };
}

/**
 * Extract only explicitly stated details. Hindi/Hinglish phrases are supported.
 * Existing facts are preserved unless a new statement overrides them.
 */
export function extractFacts(text: string, existing: RefundFacts = {}): RefundFacts {
  const facts: RefundFacts = { ...existing };
  const lower = ` ${text.toLowerCase().replace(/\s+/g, " ")} `;

  if (/\b(yesterday)\b/.test(lower)) facts.daysSincePurchase = 1;
  if (/\b(today)\b/.test(lower)) facts.daysSincePurchase = 0;
  const dayMatch = lower.match(
    /(\d{1,3})\s*(?:days?|din|दिन)\s*(?:ago|before|pehle|पहले|back)?/
  );
  if (dayMatch) facts.daysSincePurchase = Number(dayMatch[1]);
  const weekMatch = lower.match(/(\d{1,2})\s*(?:weeks?|hafte|सप्ताह)\s*(?:ago|before|pehle|पहले)?/);
  if (weekMatch) facts.daysSincePurchase = Number(weekMatch[1]) * 7;

  if (/\b(no bill|lost (?:my |the )?bill|without (?:a |the )?bill|bill nahi|बिल नहीं|don't have (?:a |the )?bill|do not have (?:a |the )?bill)\b/.test(lower)) {
    facts.hasBill = false;
  } else if (/\b(have (?:a |the )?bill|with (?:a |the )?bill|bill hai|बिल है|showed (?:a |the )?bill|bill available|found (?:my |the )?bill)\b/.test(lower)) {
    facts.hasBill = true;
  }

  if (/\b(unopened|not opened|sealed|packaging intact|nahi khola|not khola|unopened hi)\b/.test(lower)) {
    facts.isOpened = false;
  } else if (/\b(opened|khola|kholi|opened it|already opened|packet opened|seal broken)\b/.test(lower)) {
    facts.isOpened = true;
  }

  const amountMatch = lower.match(
    /(?:₹|rs\.?|inr|rupees)\s*([0-9][0-9,]*(?:\.\d{1,2})?)\b|\b(?:amount|cost|total|paid|refund(?:ed)?)\s*(?:is|of|was|=|:)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)\b/
  );
  if (amountMatch) {
    const raw = (amountMatch[1] ?? amountMatch[2]).replace(/,/g, "");
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) facts.amountINR = value;
  }

  if (/\b(upi|gpay|google pay|phonepe|phone pe|paytm)\b/.test(lower)) facts.paymentMethod = "upi";
  if (/\bcash\b/.test(lower)) facts.paymentMethod = "cash";

  return facts;
}

export function factsToJson(facts: RefundFacts): string {
  return JSON.stringify(facts);
}
