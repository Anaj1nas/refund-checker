import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, type RunningServer } from "../src/server/index.js";
import type { GeminiStreamer, StreamRequest, TextChunk } from "../src/server/gemini.js";
import { clearSession, parseSseBuffer, type ParsedEvent } from "../src/client/sse.js";

type FakeOptions = {
  chunks?: string[];
  error?: Error;
  onStream?: (request: StreamRequest, callIndex: number) => void;
  waitForAbort?: (callIndex: number) => boolean;
};

function fakeStreamer(options: FakeOptions = {}): {
  streamer: GeminiStreamer;
  requests: StreamRequest[];
} {
  const requests: StreamRequest[] = [];
  const streamer: GeminiStreamer = {
    async stream(request) {
      const callIndex = requests.length;
      requests.push(request);
      options.onStream?.(request, callIndex);
      if (options.error) throw options.error;
      const chunks = options.chunks ?? ["Mock ", "response."];
      return {
        stream: (async function* (): AsyncGenerator<TextChunk> {
          for (const text of chunks) {
            if (request.signal?.aborted) return;
            yield { text: () => text };
          }
          if (options.waitForAbort?.(callIndex) && request.signal && !request.signal.aborted) {
            await new Promise<void>((resolve) => {
              request.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
        })(),
      };
    },
  };
  return { streamer, requests };
}

async function collect(
  baseUrl: string,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ParsedEvent[]> {
  const events: ParsedEvent[] = [];
  try {
    const response = await fetch(`${baseUrl}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(response.headers.get("cache-control"), "no-cache");

    const reader = response.body?.getReader();
    assert.ok(reader, "SSE response must have a body");
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseBuffer(buffer);
      buffer = parsed.rest;
      events.push(...parsed.events);
    }
    buffer += decoder.decode();
    events.push(...parseSseBuffer(buffer).events);
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
  return events;
}

async function close(running: RunningServer): Promise<void> {
  await new Promise<void>((resolve) => running.server.close(() => resolve()));
}

function dataOf(event: ParsedEvent): Record<string, unknown> {
  return JSON.parse(event.data) as Record<string, unknown>;
}

test("SSE streams real chunk events, done event and preserves history", async () => {
  const { streamer, requests } = fakeStreamer({ chunks: ["Rules ", "apply."] });
  const running = await startServer({ streamer });
  try {
    const first = await collect(running.baseUrl, {
      sessionId: "memory-test",
      message: "Bought 3 days ago, have the bill, unopened, cost ₹800 by cash.",
      tone: "english",
    });
    assert.deepEqual(
      first.filter((event) => event.event === "chunk").map((event) => dataOf(event).text),
      ["Rules ", "apply."]
    );
    const done = first.find((event) => event.event === "done");
    assert.ok(done, "done event is required");
    assert.equal(dataOf(done).text, "Rules apply.");
    assert.equal(requests[0].facts.amountINR, 800);
    assert.equal(requests[0].history.length, 0);

    const second = await collect(running.baseUrl, {
      sessionId: "memory-test",
      message: "What if I lost the bill?",
      tone: "english",
    });
    assert.ok(second.some((event) => event.event === "done"));
    assert.equal(requests[1].history.length, 2);
    assert.equal(requests[1].history[0].role, "user");
    assert.equal(requests[1].history[1].role, "model");
    assert.equal(requests[1].facts.hasBill, false);
    assert.equal(requests[1].facts.amountINR, 800);
  } finally {
    await close(running);
  }
});

test("overlapping requests receive a structured BUSY error", async () => {
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { streamer } = fakeStreamer({
    onStream: () => started(),
    waitForAbort: () => true,
  });
  const running = await startServer({ streamer });
  try {
    const controller = new AbortController();
    const first = collect(
      running.baseUrl,
      { sessionId: "busy-test", message: "first question", tone: "english" },
      controller.signal
    );
    await startedPromise;
    const second = await collect(running.baseUrl, {
      sessionId: "busy-test",
      message: "second question",
      tone: "english",
    });
    const error = second.find((event) => event.event === "error");
    assert.ok(error);
    assert.equal(dataOf(error).code, "BUSY");
    assert.equal(second.some((event) => event.event === "done"), false);
    controller.abort();
    await first;
  } finally {
    await close(running);
  }
});

test("/clear removes server-side conversation and collected details", async () => {
  const { streamer, requests } = fakeStreamer();
  const running = await startServer({ streamer });
  try {
    await collect(running.baseUrl, {
      sessionId: "clear-test",
      message: "Bought 5 days ago, have bill, unopened, ₹400 cash.",
      tone: "english",
    });
    assert.equal(await clearSession(running.baseUrl, "clear-test"), true);
    const after = await collect(running.baseUrl, {
      sessionId: "clear-test",
      message: "New question.",
      tone: "english",
    });
    assert.ok(after.some((event) => event.event === "done"));
    assert.equal(requests[1].history.length, 0);
    assert.deepEqual(requests[1].facts, {});
  } finally {
    await close(running);
  }
});

test("Gemini failures produce structured errors without leaking secrets", async () => {
  const secret = "sk-test-secret-do-not-leak";
  const { streamer } = fakeStreamer({ error: new Error(`API key invalid ${secret}`) });
  const running = await startServer({ streamer });
  try {
    const events = await collect(running.baseUrl, {
      sessionId: "error-test",
      message: "hello",
      tone: "english",
    });
    const error = events.find((event) => event.event === "error");
    assert.ok(error);
    assert.equal(dataOf(error).code, "INVALID_API_KEY");
    assert.doesNotMatch(error.data, /sk-test-secret/);
    assert.equal(events.some((event) => event.event === "done"), false);
  } finally {
    await close(running);
  }
});

test("an overloaded Gemini model gets a clear unavailable error", async () => {
  const { streamer } = fakeStreamer({ error: new Error("503 high demand") });
  const running = await startServer({ streamer });
  try {
    const events = await collect(running.baseUrl, {
      sessionId: "overload-test",
      message: "hello",
      tone: "english",
    });
    const error = events.find((event) => event.event === "error");
    assert.ok(error);
    assert.equal(dataOf(error).code, "MODEL_UNAVAILABLE");
  } finally {
    await close(running);
  }
});

test("Gemini unavailable is reported as a network error", async () => {
  const { streamer } = fakeStreamer({ error: new Error("fetch failed") });
  const running = await startServer({ streamer });
  try {
    const events = await collect(running.baseUrl, {
      sessionId: "network-test",
      message: "hello",
      tone: "english",
    });
    const error = events.find((event) => event.event === "error");
    assert.ok(error);
    assert.equal(dataOf(error).code, "NETWORK");
  } finally {
    await close(running);
  }
});

test("interrupted SSE connection is cleaned up and does not corrupt history", async () => {
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { streamer, requests } = fakeStreamer({
    chunks: ["partial"],
    onStream: (_, index) => {
      if (index === 0) started();
    },
    waitForAbort: (index) => index === 0,
  });
  const running = await startServer({ streamer });
  try {
    const controller = new AbortController();
    const first = collect(
      running.baseUrl,
      { sessionId: "interrupt-test", message: "start", tone: "english" },
      controller.signal
    );
    await startedPromise;
    controller.abort();
    await first;

    const second = await collect(running.baseUrl, {
      sessionId: "interrupt-test",
      message: "still working?",
      tone: "english",
    });
    assert.ok(second.some((event) => event.event === "done"));
    assert.equal(requests[1].history.length, 0);
  } finally {
    await close(running);
  }
});

function replyWithDecision(text: string, decision: unknown): string[] {
  return [text, `\nDECISION_JSON:${JSON.stringify(decision)}`];
}

function setEnv(values: Record<string, string | undefined>): () => void {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function postEmail(
  baseUrl: string,
  body: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}/api/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

test("REJECT decision is delivered in chat and has no email step", async () => {
  const chunks = replyWithDecision("Your refund has been rejected.", {
    decision: "REJECT",
    facts: { daysSincePurchase: 2, hasBill: true, isOpened: true, amountINR: 400, paymentMethod: "cash" },
    reasons: ["Rule 3 failed: opened food or drink gets no refund."],
  });
  const { streamer } = fakeStreamer({ chunks });
  const running = await startServer({ streamer });
  try {
    const events = await collect(running.baseUrl, {
      sessionId: "reject-email-test",
      message: "Bought 2 days ago, have the bill, item was opened, Rs.400 cash.",
      tone: "english",
    });
    const streamed = events.filter((event) => event.event === "chunk").map((event) => dataOf(event).text).join("");
    assert.equal(streamed.trim(), "Your refund has been rejected.");
    assert.doesNotMatch(streamed, /DECISION_JSON/);
    const done = dataOf(events.find((event) => event.event === "done")!);
    assert.equal(done.decision, "REJECT");
    assert.equal(done.text, "Your refund has been rejected.");

    const email = await postEmail(running.baseUrl, {
      sessionId: "reject-email-test",
      email: "customer@example.com",
    });
    assert.equal(email.status, 400);
    assert.equal(email.json.ok, false);
  } finally {
    await close(running);
  }
});

test("APPROVE decision JSON triggers the customer approval email via Resend", async () => {
  const restoreEnv = setEnv({
    RESEND_API_KEY: "re_test_key_secret",
    SENDER_EMAIL: "cafe@example.com",
    SENDER_MAIL: undefined,
    MANAGER_EMAIL: "manager@example.com",
  });
  const originalFetch = globalThis.fetch;
  const resendCalls: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1")) return originalFetch(input, init);
    resendCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
  }) as typeof fetch;

  const { streamer } = fakeStreamer({
    chunks: replyWithDecision("Your refund is approved.", {
      decision: "APPROVE",
      facts: { daysSincePurchase: 3, hasBill: true, isOpened: false, amountINR: 400, paymentMethod: "cash" },
      reasons: ["Rules 1-3 passed and Rs.400 is not above Rs.500."],
    }),
  });
  const running = await startServer({ streamer });
  try {
    const events = await collect(running.baseUrl, {
      sessionId: "approve-email-test",
      message: "Bought 3 days ago, have the bill, unopened, Rs.400 cash.",
      tone: "english",
    });
    assert.equal(dataOf(events.find((event) => event.event === "done")!).decision, "APPROVE");

    const email = await postEmail(running.baseUrl, {
      sessionId: "approve-email-test",
      email: "customer@example.com",
    });
    assert.equal(email.status, 200);
    assert.equal(email.json.ok, true);
    assert.deepEqual(email.json.sentTo, ["customer@example.com"]);
    assert.equal(resendCalls.length, 1);
    assert.deepEqual(resendCalls[0].to, ["customer@example.com"]);
    assert.match(String(resendCalls[0].text), /Your refund is approved successfully\./i);

    // Only one email per decision.
    const second = await postEmail(running.baseUrl, {
      sessionId: "approve-email-test",
      email: "customer@example.com",
    });
    assert.equal(second.status, 400);
  } finally {
    await close(running);
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test("ASK_MANAGER decision JSON mails details to the manager and notifies the customer", async () => {
  const restoreEnv = setEnv({
    RESEND_API_KEY: "re_test_key_secret",
    SENDER_EMAIL: "cafe@example.com",
    SENDER_MAIL: undefined,
    MANAGER_EMAIL: "manager@example.com",
  });
  const originalFetch = globalThis.fetch;
  const resendCalls: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1")) return originalFetch(input, init);
    resendCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ id: "email-ok" }), { status: 200 });
  }) as typeof fetch;

  const { streamer } = fakeStreamer({
    chunks: replyWithDecision("Manager approval is required.", {
      decision: "ASK_MANAGER",
      facts: { daysSincePurchase: 3, hasBill: true, isOpened: false, amountINR: 800, paymentMethod: "upi" },
      reasons: ["Rs.800 is above the Rs.500 approval limit."],
    }),
  });
  const running = await startServer({ streamer });
  try {
    const events = await collect(running.baseUrl, {
      sessionId: "manager-email-test",
      message: "Bought 3 days ago, have the bill, unopened, Rs.800 by UPI.",
      tone: "english",
    });
    assert.equal(dataOf(events.find((event) => event.event === "done")!).decision, "ASK_MANAGER");

    const email = await postEmail(running.baseUrl, {
      sessionId: "manager-email-test",
      email: "customer@example.com",
    });
    assert.equal(email.status, 200);
    assert.equal(resendCalls.length, 2);
    assert.deepEqual(resendCalls[0].to, ["manager@example.com"]);
    assert.match(String(resendCalls[0].text), /Customer email: customer@example\.com/);
    assert.match(String(resendCalls[0].text), /Refund amount: Rs\.800/);
    assert.deepEqual(resendCalls[1].to, ["customer@example.com"]);
    assert.match(
      String(resendCalls[1].text),
      /Your refund message has been sent to the manager\. Please wait for the approval or decline\./
    );
  } finally {
    await close(running);
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});
