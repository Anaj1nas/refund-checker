import { test } from "node:test";
import assert from "node:assert/strict";
import { formatRefundDetails, processDecisionEmail } from "../src/server/email.js";
import type { RefundFacts } from "../src/rules.js";

type SentEmail = { from: string; to: string[]; subject: string; text: string };

const facts: RefundFacts = {
  daysSincePurchase: 3,
  hasBill: true,
  isOpened: false,
  amountINR: 400,
  paymentMethod: "cash",
};

function withMockedFetch<T>(
  handler: (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number; body?: unknown }>,
  run: (sent: SentEmail[], calls: { url: string; init: RequestInit }[]) => Promise<T>
): Promise<T> {
  const original = globalThis.fetch;
  const sent: SentEmail[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    const response = await handler(url, requestInit);
    if (response.body !== undefined) {
      sent.push(JSON.parse(String(requestInit.body)) as SentEmail);
    }
    return {
      ok: response.ok,
      status: response.status,
      json: async () => response.body ?? {},
    } as Response;
  }) as typeof fetch;
  return run(sent, calls).finally(() => {
    globalThis.fetch = original;
  });
}

function setEnv(values: Record<string, string | undefined>): () => void {
  const keys = Object.keys(values);
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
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

test("formatRefundDetails lists collected facts and SOP reasons", () => {
  const text = formatRefundDetails(facts, ["Rules 1-3 passed."]);
  assert.match(text, /Days since purchase: 3/);
  assert.match(text, /Bill shown: Yes/);
  assert.match(text, /Item opened: No/);
  assert.match(text, /Refund amount: Rs\.400/);
  assert.match(text, /Original payment method: CASH/);
  assert.match(text, /Rules 1-3 passed\./);
});

test("APPROVE emails the customer with the approval message and all details", async () => {
  const restore = setEnv({
    RESEND_API_KEY: "re_test_key_secret",
    SENDER_EMAIL: "cafe@example.com",
    SENDER_MAIL: undefined,
    MANAGER_EMAIL: "manager@example.com",
  });
  try {
    await withMockedFetch(
      async () => ({ ok: true, status: 200, body: { id: "email-1" } }),
      async (sent, calls) => {
        const outcome = await processDecisionEmail({
          decision: "APPROVE",
          customerEmail: "customer@example.com",
          facts,
          reasons: ["Rules 1-3 passed."],
        });
        assert.equal(outcome.ok, true);
        assert.deepEqual(sent.length, 1);
        assert.equal(calls[0].url, "https://api.resend.com/emails");
        assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer re_test_key_secret");
        assert.equal(sent[0].from, "cafe@example.com");
        assert.deepEqual(sent[0].to, ["customer@example.com"]);
        assert.match(sent[0].text, /Your refund is approved successfully\./i);
        assert.match(sent[0].text, /Refund amount: Rs\.400/);
        assert.match(sent[0].text, /Refund method: CASH/);
      }
    );
  } finally {
    restore();
  }
});

test("ASK_MANAGER emails all details to the manager and notifies the customer", async () => {
  const restore = setEnv({
    RESEND_API_KEY: "re_test_key_secret",
    SENDER_MAIL: "cafe@example.com",
    SENDER_EMAIL: undefined,
    MANAGER_EMAIL: "manager@example.com",
  });
  try {
    await withMockedFetch(
      async () => ({ ok: true, status: 200, body: { id: "email-ok" } }),
      async (sent) => {
        const outcome = await processDecisionEmail({
          decision: "ASK_MANAGER",
          customerEmail: "customer@example.com",
          facts: { ...facts, amountINR: 800, paymentMethod: "upi" },
          reasons: ["Rs.800 is above the approval limit."],
        });
        assert.equal(outcome.ok, true);
        assert.equal(sent.length, 2);
        assert.deepEqual(sent[0].to, ["manager@example.com"]);
        assert.match(sent[0].text, /Customer email: customer@example\.com/);
        assert.match(sent[0].text, /Refund amount: Rs\.800/);
        assert.match(sent[0].text, /Original payment method: UPI/);
        assert.match(sent[0].text, /Rs\.800 is above the approval limit\./);
        assert.deepEqual(sent[1].to, ["customer@example.com"]);
        assert.match(
          sent[1].text,
          /Your refund message has been sent to the manager\. Please wait for the approval or decline\./
        );
      }
    );
  } finally {
    restore();
  }
});

test("missing configuration produces a clear error without leaking the key", async () => {
  const restore = setEnv({
    RESEND_API_KEY: "re_secret_value_123",
    SENDER_EMAIL: undefined,
    SENDER_MAIL: undefined,
    MANAGER_EMAIL: undefined,
  });
  try {
    const outcome = await processDecisionEmail({
      decision: "ASK_MANAGER",
      customerEmail: "customer@example.com",
      facts,
      reasons: [],
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /(MANAGER_EMAIL|SENDER_EMAIL) is missing from \.env/);
      assert.doesNotMatch(outcome.error, /re_secret_value_123/);
    }
  } finally {
    restore();
  }
});

test("Resend failures are reported cleanly and do not expose secrets", async () => {
  const restore = setEnv({
    RESEND_API_KEY: "re_secret_value_123",
    SENDER_EMAIL: "cafe@example.com",
    SENDER_MAIL: undefined,
    MANAGER_EMAIL: "manager@example.com",
  });
  try {
    await withMockedFetch(
      async () => ({ ok: false, status: 403, body: { message: "Forbidden re_secret_value_123" } }),
      async () => {
        const outcome = await processDecisionEmail({
          decision: "APPROVE",
          customerEmail: "customer@example.com",
          facts,
          reasons: [],
        });
        assert.equal(outcome.ok, false);
        if (!outcome.ok) {
          assert.match(outcome.error, /HTTP 403/);
          assert.doesNotMatch(outcome.error, /re_secret_value_123/);
          assert.doesNotMatch(outcome.error, /cafe@example\.com/);
        }
      }
    );
  } finally {
    restore();
  }
});
