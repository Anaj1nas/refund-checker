import http from "node:http";
import {
  DecisionStreamSplitter,
  isValidEmail,
  parseAssistantReply,
  resolveDecision,
  type DecisionValue,
} from "../decision.js";
import { isTone, type Tone } from "../prompt.js";
import { extractFacts } from "../rules.js";
import { processDecisionEmail } from "./email.js";
import { appendHistory, clearSession, getSession, type HistoryEntry } from "./session.js";
import { logAction, logDecision } from "./log.js";
import type { GeminiStreamer } from "./gemini.js";

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 32_000;

export type ServerOptions = {
  streamer: GeminiStreamer;
  settleTimeoutMs?: number;
};

export type RunningServer = {
  server: http.Server;
  port: number;
  baseUrl: string;
};

type ErrorCode =
  | "INVALID_REQUEST"
  | "BUSY"
  | "INVALID_API_KEY"
  | "RATE_LIMIT"
  | "NETWORK"
  | "TIMEOUT"
  | "ABORTED"
  | "EMPTY_RESPONSE"
  | "MODEL_UNAVAILABLE"
  | "GEMINI_ERROR";

const ERROR_TEXT: Record<ErrorCode, string> = {
  INVALID_REQUEST: "Invalid request. Please send a non-empty message, a session id and a valid tone.",
  BUSY: "A response is already streaming. Please wait for it to finish.",
  INVALID_API_KEY: "Gemini API key error. Check GEMINI_API_KEY in your .env file.",
  RATE_LIMIT: "Gemini rate/quota limit reached. Please wait a moment and try again.",
  NETWORK: "Network error while contacting Gemini. Check your internet connection.",
  TIMEOUT: "Gemini took too long to respond. Please try again.",
  ABORTED: "Request cancelled.",
  EMPTY_RESPONSE: "Gemini returned an empty response. Please try again.",
  MODEL_UNAVAILABLE: "Gemini is temporarily unavailable or overloaded. Please try again shortly.",
  GEMINI_ERROR: "Gemini could not answer right now. Please try again or contact the manager.",
};

function sendEvent(res: http.ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readBody(req: http.IncomingMessage, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        reject(new Error("Request body too large."));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
    signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

function classifyError(error: unknown, codeHint?: ErrorCode): { code: ErrorCode; message: string } {
  if (codeHint) return { code: codeHint, message: ERROR_TEXT[codeHint] };
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();
  if (/api[\s_-]?key|api_key_invalid|permission denied|unauthorized|401|403/.test(lower)) {
    return { code: "INVALID_API_KEY", message: ERROR_TEXT.INVALID_API_KEY };
  }
  if (/429|quota|rate limit|resource exhausted/.test(lower)) {
    return { code: "RATE_LIMIT", message: ERROR_TEXT.RATE_LIMIT };
  }
  if (/503|502|504|high demand|overloaded|temporarily unavailable/.test(lower)) {
    return { code: "MODEL_UNAVAILABLE", message: ERROR_TEXT.MODEL_UNAVAILABLE };
  }
  if (/abort|cancel/.test(lower)) return { code: "ABORTED", message: ERROR_TEXT.ABORTED };
  if (/timeout|timed out/.test(lower)) return { code: "TIMEOUT", message: ERROR_TEXT.TIMEOUT };
  if (/fetch failed|enotfound|econnreset|socket hang up|network|offline/.test(lower)) {
    return { code: "NETWORK", message: ERROR_TEXT.NETWORK };
  }
  // Never echo raw SDK errors: they may contain request details or secrets.
  return { code: "GEMINI_ERROR", message: ERROR_TEXT.GEMINI_ERROR };
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
  const available = signals.filter(Boolean);
  if (typeof AbortSignal.any === "function") return AbortSignal.any(available);
  const controller = new AbortController();
  for (const signal of available) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

export function createServer(options: ServerOptions): http.Server {
  const { streamer, settleTimeoutMs = REQUEST_TIMEOUT_MS } = options;

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/api/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, service: "chai-corner-refund-sse" }));
      return;
    }

    if (url.pathname === "/api/chat/clear" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req) || "{}") as { sessionId?: unknown };
        if (typeof body.sessionId !== "string" || !body.sessionId) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "sessionId is required." }));
          return;
        }
        clearSession(body.sessionId);
        logAction({ sessionId: body.sessionId, action: "session_cleared", outcome: "success" });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Invalid clear request." }));
      }
      return;
    }

    if (url.pathname === "/api/email" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req) || "{}") as {
          sessionId?: unknown;
          email?: unknown;
        };
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const email = typeof body.email === "string" ? body.email.trim() : "";
        if (!sessionId || !isValidEmail(email)) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "A valid email address and session id are required." }));
          return;
        }
        const session = getSession(sessionId);
        const pending = session.pendingDecision;
        if (!pending) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "No pending email step. Ask about a refund first." }));
          return;
        }
        const outcome = await processDecisionEmail({
          decision: pending.decision,
          customerEmail: email,
          facts: session.facts,
          reasons: pending.reasons,
        });
        if (!outcome.ok) {
          logAction({
            sessionId,
            action: "email_send",
            outcome: "failure",
            decision: pending.decision,
            email,
            error: outcome.error,
          });
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: outcome.error }));
          return;
        }
        logAction({
          sessionId,
          action: "email_send",
          outcome: "success",
          decision: pending.decision,
          email,
          sentTo: outcome.sentTo,
          message: outcome.message,
        });
        session.pendingDecision = undefined;
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, message: outcome.message, sentTo: outcome.sentTo }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Invalid email request." }));
      }
      return;
    }

    if (url.pathname !== "/api/chat/stream" || req.method !== "POST") {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found." }));
      return;
    }

    const clientController = new AbortController();
    let clientClosed = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        clientController.abort();
      }
    });
    req.on("aborted", () => {
      clientClosed = true;
      clientController.abort();
    });

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    (res.socket as { setNoDelay?: (value: boolean) => void } | null)?.setNoDelay?.(true);
    // SSE comments keep the connection warm and make the "waiting for first chunk" state feel alive.
    if (!res.writableEnded && !res.destroyed) res.write(": connected\n\n");
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(heartbeat);
        return;
      }
      res.write(": ping\n\n");
    }, 15_000);

    let payload: { sessionId?: unknown; message?: unknown; tone?: unknown; clear?: unknown };
    try {
      payload = JSON.parse(await readBody(req, clientController.signal) || "{}");
    } catch {
      const err = classifyError(new Error("invalid request"));
      sendEvent(res, "error", { code: err.code, message: err.message });
      res.end();
      return;
    }

    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
    const message = typeof payload.message === "string" ? payload.message.trim() : "";
    const tone: Tone = isTone(payload.tone) ? (payload.tone.toLowerCase() as Tone) : "english";

    if (!sessionId || !message || (payload.clear !== undefined && typeof payload.clear !== "boolean")) {
      const err = classifyError(new Error("invalid request"));
      sendEvent(res, "error", { code: err.code, message: err.message });
      res.end();
      return;
    }

    if (payload.clear) clearSession(sessionId);
    const session = getSession(sessionId);

    if (session.busy) {
      sendEvent(res, "error", { code: "BUSY", message: ERROR_TEXT.BUSY });
      res.end();
      return;
    }

    session.busy = true;
    session.tone = tone;
    session.facts = extractFacts(message, session.facts);

    const history: HistoryEntry[] = session.history.map((entry) => ({ ...entry }));
    const timeoutSignal = AbortSignal.timeout(settleTimeoutMs);
    const signal = combineSignals([clientController.signal, timeoutSignal]);

    try {
      const result = await streamer.stream({
        message,
        tone,
        facts: session.facts,
        history,
        signal,
      });
      let full = "";
      const splitter = new DecisionStreamSplitter();
      for await (const chunk of result.stream) {
        if (clientClosed || signal.aborted) break;
        let text = "";
        try {
          text = chunk.text() ?? "";
        } catch {
          text = "";
        }
        if (!text) continue;
        full += text;
        const visible = splitter.push(text);
        if (visible) sendEvent(res, "chunk", { text: visible });
      }
      const tail = clientClosed ? "" : splitter.finish();
      if (tail) sendEvent(res, "chunk", { text: tail });

      const finalText = full.trim();
      if (clientClosed) {
        // Cancelled by the client: discard partial text, keep history clean.
      } else if (timeoutSignal.aborted) {
        sendEvent(res, "error", { code: "TIMEOUT", message: ERROR_TEXT.TIMEOUT });
      } else if (!finalText) {
        const err = classifyError(new Error("empty response"), "EMPTY_RESPONSE");
        sendEvent(res, "error", { code: err.code, message: err.message });
      } else {
        const parsed = parseAssistantReply(full);
        const resolved = resolveDecision(parsed.decision, session.facts);
        const decision: DecisionValue = resolved.decision;
        const reasons = resolved.reasons;
        const displayText =
          parsed.displayText ||
          (resolved.malformed
            ? "The assistant could not return a structured decision. Please try again."
            : reasons.join(" "));
        session.pendingDecision =
          decision === "APPROVE" || decision === "ASK_MANAGER"
            ? { decision, reasons, createdAt: Date.now() }
            : undefined;
        appendHistory(session, message, finalText);
        logDecision({
          sessionId,
          decision,
          reasons,
          facts: session.facts,
          tone,
          source: "chat",
        });
        if (decision === "APPROVE" || decision === "ASK_MANAGER") {
          logAction({
            sessionId,
            action: "decision_requires_email",
            outcome: "success",
            decision,
            message: "Awaiting customer email for notification/escalation.",
          });
        }
        sendEvent(res, "done", {
          text: displayText,
          tone,
          facts: session.facts,
          decision,
          reasons,
          decisionJsonMissing: resolved.malformed,
        });
      }
    } catch (error) {
      if (!clientClosed) {
        const err = timeoutSignal.aborted
          ? { code: "TIMEOUT" as ErrorCode, message: ERROR_TEXT.TIMEOUT }
          : classifyError(error);
        sendEvent(res, "error", { code: err.code, message: err.message });
      }
    } finally {
      clearInterval(heartbeat);
      session.busy = false;
      if (!res.writableEnded) res.end();
    }
  });
}

export function startServer(options: ServerOptions): Promise<RunningServer> {
  const server = createServer(options);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not determine the local server port."));
        return;
      }
      resolve({
        server,
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}`,
      });
    });
  });
}
