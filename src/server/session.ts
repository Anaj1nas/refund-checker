import type { Tone } from "../prompt.js";
import type { EmailAction } from "./email.js";
import type { RefundFacts } from "../rules.js";

export type HistoryEntry = { role: "user" | "model"; text: string };

export type PendingDecision = {
  decision: EmailAction;
  reasons: string[];
  createdAt: number;
};

export type Session = {
  id: string;
  history: HistoryEntry[];
  facts: RefundFacts;
  tone: Tone;
  busy: boolean;
  pendingDecision?: PendingDecision;
  createdAt: number;
};

const MAX_HISTORY_MESSAGES = 20; // 10 user + 10 assistant turns
const MAX_HISTORY_CHARS = 12_000;

const sessions = new Map<string, Session>();

export function getSession(id: string): Session {
  let session = sessions.get(id);
  if (!session) {
    session = { id, history: [], facts: {}, tone: "english", busy: false, createdAt: Date.now() };
    sessions.set(id, session);
  }
  return session;
}

export function clearSession(id: string): void {
  sessions.delete(id);
}

export function appendHistory(session: Session, userText: string, modelText: string): void {
  session.history.push({ role: "user", text: userText }, { role: "model", text: modelText });
  session.history = trimHistory(session.history);
}

/** Keep recent context within a reasonable model context window. */
export function trimHistory(history: HistoryEntry[]): HistoryEntry[] {
  let kept = history.slice(-MAX_HISTORY_MESSAGES);
  let total = kept.reduce((sum, entry) => sum + entry.text.length, 0);
  while (kept.length > 2 && total > MAX_HISTORY_CHARS) {
    const removed = kept.shift() as HistoryEntry;
    total -= removed.text.length;
  }
  return kept;
}
