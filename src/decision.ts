import { decideRefund, type RefundFacts } from "./rules.js";

/** Marker the assistant appends after its human-readable reply. */
export const DECISION_MARKER = "DECISION_JSON:";

export type ActionDecision = "APPROVE" | "REJECT" | "ASK_MANAGER";
export type DecisionValue = ActionDecision | "NONE";

/** Structured decision passed from the AI to the application code. */
export type DecisionPayload = {
  decision: DecisionValue;
  facts: RefundFacts;
  reasons: string[];
};

export type ParsedAssistantReply = {
  displayText: string;
  decision: DecisionPayload | null;
  malformedJson: boolean;
};

export type ResolvedDecision = {
  decision: DecisionValue;
  reasons: string[];
  malformed: boolean;
};

export function isValidEmail(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function normalizeDecision(value: unknown): DecisionValue | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (["APPROVE", "APPROVED", "ACCEPT", "ACCEPTED"].includes(key)) return "APPROVE";
  if (["REJECT", "REJECTED", "DECLINE", "DECLINED"].includes(key)) return "REJECT";
  if (["ASK_MANAGER", "MANAGER", "MANAGER_APPROVAL", "ESCALATE"].includes(key)) return "ASK_MANAGER";
  if (["NONE", "INSUFFICIENT_INFO", "UNKNOWN", ""].includes(key)) return "NONE";
  return null;
}

function sanitizeFacts(value: unknown): RefundFacts {
  if (!value || typeof value !== "object") return {};
  const raw = value as Record<string, unknown>;
  const facts: RefundFacts = {};
  if (typeof raw.daysSincePurchase === "number" && Number.isFinite(raw.daysSincePurchase) && raw.daysSincePurchase >= 0) {
    facts.daysSincePurchase = raw.daysSincePurchase;
  }
  if (typeof raw.hasBill === "boolean") facts.hasBill = raw.hasBill;
  if (typeof raw.isOpened === "boolean") facts.isOpened = raw.isOpened;
  if (typeof raw.amountINR === "number" && Number.isFinite(raw.amountINR) && raw.amountINR >= 0) {
    facts.amountINR = raw.amountINR;
  }
  if (raw.paymentMethod === "cash" || raw.paymentMethod === "upi") {
    facts.paymentMethod = raw.paymentMethod;
  }
  return facts;
}

/**
 * Splits the assistant reply into display text and the machine-readable
 * decision JSON. The JSON never reaches the terminal UI.
 */
export function parseAssistantReply(raw: string): ParsedAssistantReply {
  const markerIndex = raw.indexOf(DECISION_MARKER);
  if (markerIndex === -1) {
    return { displayText: raw.trim(), decision: null, malformedJson: false };
  }

  const displayText = raw.slice(0, markerIndex).trim();
  const tail = raw.slice(markerIndex + DECISION_MARKER.length).trim();
  const start = tail.indexOf("{");
  const end = tail.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return { displayText, decision: null, malformedJson: true };
  }

  try {
    const parsed = JSON.parse(tail.slice(start, end + 1)) as Record<string, unknown>;
    const decision = normalizeDecision(parsed.decision);
    if (!decision) return { displayText, decision: null, malformedJson: true };
    const reasons = Array.isArray(parsed.reasons)
      ? parsed.reasons.filter((item): item is string => typeof item === "string").slice(0, 10)
      : [];
    return {
      displayText,
      decision: { decision, facts: sanitizeFacts(parsed.facts), reasons },
      malformedJson: false,
    };
  } catch {
    return { displayText, decision: null, malformedJson: true };
  }
}

/**
 * Streaming splitters hold back only the few characters that could still become
 * the decision marker, so genuine Gemini chunks stream out without the JSON.
 */
export class DecisionStreamSplitter {
  private buffer = "";
  private found = false;

  /** Only holds back characters that are actually a partial marker prefix. */
  private static partialPrefix(text: string): number {
    const max = Math.min(text.length, DECISION_MARKER.length - 1);
    for (let length = max; length > 0; length--) {
      if (DECISION_MARKER.startsWith(text.slice(text.length - length))) return length;
    }
    return 0;
  }

  push(chunk: string): string {
    if (this.found) return "";
    this.buffer += chunk;
    const index = this.buffer.indexOf(DECISION_MARKER);
    if (index !== -1) {
      this.found = true;
      const visible = this.buffer.slice(0, index);
      this.buffer = "";
      return visible;
    }
    const hold = DecisionStreamSplitter.partialPrefix(this.buffer);
    const visible = hold === 0 ? this.buffer : this.buffer.slice(0, this.buffer.length - hold);
    this.buffer = hold === 0 ? "" : this.buffer.slice(this.buffer.length - hold);
    return visible;
  }

  finish(): string {
    if (this.found) return "";
    this.found = true;
    const rest = this.buffer;
    this.buffer = "";
    return rest;
  }
}

/**
 * The SOP is authoritative. When the facts are complete, the pure SOP decision
 * drives the email workflow even if the model forgot/malformed the JSON marker.
 * An AI decision can never override the SOP outcome.
 */
export function resolveDecision(
  parsed: DecisionPayload | null,
  facts: RefundFacts
): ResolvedDecision {
  const sop = decideRefund(facts);
  if (sop.decision === "INSUFFICIENT_INFO") {
    return { decision: "NONE", reasons: sop.reasons, malformed: false };
  }
  // Facts are complete: the SOP decision is actionable. Use it as the source of
  // truth even if the model omitted/malformed DECISION_JSON or returned a mismatched value.
  const malformed = !parsed || parsed.decision === "NONE" || parsed.decision !== sop.decision;
  return { decision: sop.decision, reasons: sop.reasons, malformed };
}
