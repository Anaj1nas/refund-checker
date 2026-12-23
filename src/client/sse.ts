import type { DecisionValue } from "../decision.js";
import type { RefundFacts } from "../rules.js";
import type { Tone } from "../prompt.js";

export type ParsedEvent = { event: string; data: string };

/** Genuine SSE framing parser: handles LF/CRLF, comments and split chunks. */
export function parseSseBuffer(buffer: string): { events: ParsedEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const events: ParsedEvent[] = [];
  let cursor = 0;

  while (true) {
    const boundary = normalized.indexOf("\n\n", cursor);
    if (boundary === -1) break;
    const block = normalized.slice(cursor, boundary);
    cursor = boundary + 2;

    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim() || "message";
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (dataLines.length > 0) events.push({ event, data: dataLines.join("\n") });
  }

  return { events, rest: normalized.slice(cursor) };
}

export type DonePayload = {
  text: string;
  tone: Tone;
  facts: RefundFacts;
  decision?: DecisionValue;
  reasons?: string[];
  decisionJsonMissing?: boolean;
};

export type StreamCallbacks = {
  onChunk: (text: string) => void;
  onDone: (payload: DonePayload) => void;
  onError: (code: string, message: string) => void;
  signal?: AbortSignal;
};

export type StreamOptions = {
  baseUrl: string;
  sessionId: string;
  message: string;
  tone: Tone;
} & StreamCallbacks;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/**
 * POSTs to the local SSE endpoint and exposes text chunks as they arrive.
 * Nothing is split or faked here: every chunk is one real SSE `chunk` event.
 */
export async function streamChat(options: StreamOptions): Promise<void> {
  const { baseUrl, sessionId, message, tone, onChunk, onDone, onError, signal } = options;
  let completed = false;

  try {
    const response = await fetch(`${baseUrl}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ sessionId, message, tone }),
      signal,
    });

    if (!response.ok) {
      onError("HTTP_ERROR", `Local server returned HTTP ${response.status}.`);
      return;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      onError("MALFORMED_SSE", "Server did not return a text/event-stream response.");
      return;
    }
    if (!response.body) {
      onError("NETWORK", "No response stream was received from the local server.");
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handle = (event: ParsedEvent) => {
      if (completed) return;
      let data: Record<string, unknown>;
      try {
        data = asRecord(JSON.parse(event.data));
      } catch {
        onError("MALFORMED_SSE", "Ignored a malformed server event.");
        return;
      }
      if (event.event === "chunk") {
        if (typeof data.text === "string" && data.text) onChunk(data.text);
        return;
      }
      if (event.event === "done") {
        completed = true;
        onDone({
          text: typeof data.text === "string" ? data.text : "",
          tone: typeof data.tone === "string" ? (data.tone as Tone) : tone,
          facts: asRecord(data.facts) as RefundFacts,
          decision: typeof data.decision === "string" ? (data.decision as DecisionValue) : undefined,
          reasons: Array.isArray(data.reasons)
            ? data.reasons.filter((item): item is string => typeof item === "string")
            : undefined,
          decisionJsonMissing: data.decisionJsonMissing === true,
        });
        return;
      }
      if (event.event === "error") {
        completed = true;
        onError(
          typeof data.code === "string" ? data.code : "UNKNOWN",
          typeof data.message === "string" ? data.message : "Unknown streaming error."
        );
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseBuffer(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) handle(event);
      if (completed) break;
    }

    if (!completed) {
      buffer += decoder.decode();
      const parsed = parseSseBuffer(buffer);
      for (const event of parsed.events) handle(event);
    }
    if (!completed && !signal?.aborted) {
      onError("INTERRUPTED", "The response stream ended before it completed. Please try again.");
    }
  } catch (error) {
    if (signal?.aborted) return;
    const raw = error instanceof Error ? error.message : String(error);
    const code = /fetch failed|enotfound|econnreset|network/i.test(raw) ? "NETWORK" : "STREAM_ERROR";
    onError(code, "Could not reach the local refund server. Please try again.");
  }
}

export async function clearSession(baseUrl: string, sessionId: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/api/chat/clear`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export type DecisionEmailResult =
  | { ok: true; message: string; sentTo: string[] }
  | { ok: false; error: string };

/** Sends the customer email for the server-side pending decision. */
export async function sendDecisionEmail(
  baseUrl: string,
  sessionId: string,
  email: string
): Promise<DecisionEmailResult> {
  try {
    const response = await fetch(`${baseUrl}/api/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, email }),
    });
    const body = (await response.json()) as {
      ok?: boolean;
      message?: unknown;
      sentTo?: unknown;
      error?: unknown;
    };
    if (response.ok && body.ok === true) {
      return {
        ok: true,
        message: typeof body.message === "string" ? body.message : "Email sent.",
        sentTo: Array.isArray(body.sentTo)
          ? body.sentTo.filter((item): item is string => typeof item === "string")
          : [],
      };
    }
    return {
      ok: false,
      error: typeof body.error === "string" ? body.error : "Could not send email.",
    };
  } catch {
    return { ok: false, error: "Could not reach the local refund server. Please try again." };
  }
}
