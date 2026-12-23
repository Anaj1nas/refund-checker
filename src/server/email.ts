import "dotenv/config";
import type { ActionDecision } from "../decision.js";
import { formatINR, type RefundFacts } from "../rules.js";

export type EmailAction = Extract<ActionDecision, "APPROVE" | "ASK_MANAGER">;

export type DecisionEmailRequest = {
  decision: EmailAction;
  customerEmail: string;
  facts: RefundFacts;
  reasons: string[];
};

export type EmailOutcome =
  | { ok: true; message: string; sentTo: string[] }
  | { ok: false; error: string };

function env(name: string): string {
  return process.env[name]?.trim() ?? "";
}

function senderEmail(): string {
  // .env.example uses SENDER_EMAIL; accept SENDER_MAIL as an alias.
  return env("SENDER_EMAIL") || env("SENDER_MAIL");
}

function renderValue(value: boolean | number | string | undefined): string {
  if (value === undefined) return "Unknown";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

export function formatRefundDetails(facts: RefundFacts, reasons: string[]): string {
  const lines = [
    "Refund details (from the Cafe Refund SOP assessment):",
    `- Days since purchase: ${renderValue(facts.daysSincePurchase)}`,
    `- Bill shown: ${renderValue(facts.hasBill)}`,
    `- Item opened: ${renderValue(facts.isOpened)}`,
    `- Refund amount: ${facts.amountINR === undefined ? "Unknown" : formatINR(facts.amountINR)}`,
    `- Original payment method: ${facts.paymentMethod ? facts.paymentMethod.toUpperCase() : "Unknown"}`,
  ];
  if (reasons.length > 0) {
    lines.push("", "Reason(s):", ...reasons.map((reason) => `  - ${reason}`));
  }
  return lines.join("\n");
}

async function sendResendEmail(to: string, subject: string, text: string): Promise<void> {
  const apiKey = env("RESEND_API_KEY");
  const from = senderEmail();
  if (!apiKey) throw new Error("RESEND_API_KEY is missing from .env.");
  if (!from) throw new Error("SENDER_EMAIL (or SENDER_MAIL) is missing from .env.");

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from, to: [to], subject, text }),
  });

  if (!response.ok) {
    let detail = "";
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body.message === "string") detail = body.message.slice(0, 200);
    } catch {
      // Response was not JSON; the status is enough.
    }
    throw new Error(
      `Resend could not send the email (HTTP ${response.status})${detail ? `: ${detail}` : ""}.`
    );
  }
}

/** Sends the customer and/or manager emails after a structured decision. */
export async function processDecisionEmail(request: DecisionEmailRequest): Promise<EmailOutcome> {
  const { decision, customerEmail, facts, reasons } = request;
  const details = formatRefundDetails(facts, reasons);
  const method = facts.paymentMethod
    ? `Refund method: ${facts.paymentMethod.toUpperCase()} (same way the customer paid).`
    : "Refund method: same way the customer paid (cash or UPI).";

  try {
    if (decision === "APPROVE") {
      const subject = "Chai Corner Cafe - Your refund is approved";
      const text = [
        "Hello,",
        "",
        "Your refund is approved successfully.",
        "",
        details,
        "",
        method,
        "",
        "Thank you for visiting Chai Corner Cafe.",
      ].join("\n");
      await sendResendEmail(customerEmail, subject, text);
      return {
        ok: true,
        message: `Your refund is approved successfully. A confirmation email has been sent to ${customerEmail}.`,
        sentTo: [customerEmail],
      };
    }

    const managerEmail = env("MANAGER_EMAIL");
    if (!managerEmail) throw new Error("MANAGER_EMAIL is missing from .env.");

    await sendResendEmail(
      managerEmail,
      "Chai Corner Cafe - Manager approval required for refund",
      [
        "A refund request requires manager approval under the Cafe Refund SOP.",
        "",
        `Customer email: ${customerEmail}`,
        "",
        details,
        "",
        method,
      ].join("\n")
    );

    await sendResendEmail(
      customerEmail,
      "Chai Corner Cafe - Your refund request has been sent to the manager",
      [
        "Hello,",
        "",
        "Your refund message has been sent to the manager. Please wait for the approval or decline.",
        "",
        details,
        "",
        "Thank you for visiting Chai Corner Cafe.",
      ].join("\n")
    );

    return {
      ok: true,
      message: `Your refund message has been sent to the manager. Please wait for the approval or decline. A copy of this notice was sent to ${customerEmail}.`,
      sentTo: [managerEmail, customerEmail],
    };
  } catch (error) {
    // Never include the API key or sender address in client-facing errors.
    const raw = error instanceof Error ? error.message : String(error);
    let safe = raw;
    const key = env("RESEND_API_KEY");
    const from = senderEmail();
    if (key) safe = safe.split(key).join("[redacted]");
    if (from) safe = safe.split(from).join("[redacted]");
    return { ok: false, error: safe };
  }
}
