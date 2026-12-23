import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// pdf-parse v1 exports a function through CommonJS.
const pdfParse: (data: Buffer) => Promise<{ text: string }> = require("pdf-parse");

const here = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(here, "..");

export const SOP_CANDIDATES = [
  "Cafe refund SOP (1).pdf",
  "Cafe-refund SOP.pdf",
  "Cafe refund SOP.pdf",
];

export type SopDocument = { text: string; fileName: string };

/**
 * Rules verified directly from "Cafe refund SOP (1).pdf".
 * These constants are used only for deterministic summaries/checks; the model
 * always receives the real PDF text as its source of truth.
 */
export const SOP_FACTS = {
  maxDays: 7,
  managerThresholdINR: 500,
  requiresBill: true,
  openedItemsRefundable: false,
  refundMethod: "same way the customer paid (cash or UPI)",
} as const;

export function resolveSopPath(): string {
  for (const name of SOP_CANDIDATES) {
    const candidate = path.resolve(PROJECT_ROOT, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  const tried = SOP_CANDIDATES.map((name) => path.resolve(PROJECT_ROOT, name)).join("\n  - ");
  throw new Error(
    `SOP PDF not found. Looked for:\n  - ${tried}\nPlace the Cafe refund SOP PDF in the project folder.`
  );
}

export async function readSop(): Promise<SopDocument> {
  const sopPath = resolveSopPath();
  let data: Buffer;
  try {
    data = fs.readFileSync(sopPath);
  } catch (error) {
    throw new Error(`Could not read the SOP PDF: ${safeReason(error)}`);
  }
  try {
    const parsed = await pdfParse(data);
    const text = parsed.text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!text) {
      throw new Error("No text could be extracted from the PDF.");
    }
    return { text, fileName: path.basename(sopPath) };
  } catch (error) {
    throw new Error(`Could not parse the SOP PDF: ${safeReason(error)}`);
  }
}

/** Returns warnings if the extracted SOP no longer matches the verified facts. */
export function verifySopFacts(text: string): string[] {
  const warnings: string[] = [];
  const normalized = text.replace(/\s+/g, " ").replace(/₹/g, "Rs.");
  if (!/\bwithin\s+7\s+days\b/i.test(normalized)) {
    warnings.push("Could not confirm the 7-day rule in the extracted SOP text.");
  }
  if (!/\babove\s+Rs\.?\s*500\b/i.test(normalized)) {
    warnings.push("Could not confirm the Rs.500 manager-approval threshold in the extracted SOP text.");
  }
  if (!/show the bill/i.test(normalized)) {
    warnings.push("Could not confirm the bill requirement in the extracted SOP text.");
  }
  if (!/opened/i.test(normalized)) {
    warnings.push("Could not confirm the opened-item rule in the extracted SOP text.");
  }
  return warnings;
}

export function sopRulesSummary(): string {
  return [
    `1. Refund only within ${SOP_FACTS.maxDays} days of purchase.`,
    `2. The customer must show the bill.`,
    `3. Opened food or drink gets no refund.`,
    `4. Refunds above Rs.${SOP_FACTS.managerThresholdINR} need manager approval.`,
    `5. Refunds are paid back ${SOP_FACTS.refundMethod}.`,
    "",
    "If rules 1-3 fail: REJECT. If they pass and the amount is above",
    `Rs.${SOP_FACTS.managerThresholdINR}: ASK MANAGER. Otherwise: APPROVE.`,
  ].join("\n");
}

function safeReason(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const message = error.message.replace(/sk-[A-Za-z0-9_-]+/gi, "[redacted]");
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
}
