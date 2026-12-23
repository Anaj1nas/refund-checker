import fs from "node:fs";
import path from "node:path";

export type LogLevel = "DECISION" | "ACTION" | "INFO" | "ERROR";

const LOG_DIR = path.resolve(process.cwd(), "logs");

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatDate(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatDateTime(d: Date = new Date()): string {
  return `${formatDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function ensureLogDir(): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function logFilePath(d: Date = new Date()): string {
  return path.join(LOG_DIR, `${formatDate(d)}.txt`);
}

function sanitize(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  // Keep logs single-line friendly but preserve content.
  return text.replace(/\r?\n/g, " ").trim();
}

export function appendLog(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  try {
    ensureLogDir();
    const now = new Date();
    const metaStr = meta && Object.keys(meta).length > 0 ? ` | ${sanitize(meta)}` : "";
    const line = `[${formatDateTime(now)}] [${level}] ${sanitize(message)}${metaStr}\n`;
    fs.appendFileSync(logFilePath(now), line, "utf8");
  } catch {
    // Logging must never break the refund flow.
  }
}

export function logDecision(details: {
  sessionId: string;
  decision: string;
  reasons: string[];
  facts: unknown;
  tone?: string;
  source?: string;
}): void {
  appendLog("DECISION", "Refund decision resolved", {
    sessionId: details.sessionId,
    decision: details.decision,
    reasons: details.reasons,
    facts: details.facts,
    tone: details.tone ?? "unknown",
    source: details.source ?? "sse",
  });
}

export function logAction(details: {
  sessionId: string;
  action: string;
  outcome: "success" | "failure";
  decision?: string;
  email?: string;
  sentTo?: string[];
  message?: string;
  error?: string;
}): void {
  appendLog("ACTION", details.action, {
    sessionId: details.sessionId,
    outcome: details.outcome,
    decision: details.decision,
    email: details.email,
    sentTo: details.sentTo,
    message: details.message,
    error: details.error,
  });
}
