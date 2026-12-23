import http from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSseBuffer, streamChat } from "../src/client/sse.js";

test("SSE parser handles split chunks, CRLF and comments", () => {
  const first = parseSseBuffer(": ping\r\nevent: chunk\r\ndata: hel");
  assert.deepEqual(first.events, []);
  const second = parseSseBuffer(first.rest + "lo\r\n\r\nevent: done\r\ndata: {\"text\":\"hello\"}\r\n\r\n");
  assert.equal(second.events.length, 2);
  assert.equal(second.events[0].event, "chunk");
  assert.equal(second.events[0].data, "hello");
  assert.equal(second.events[1].event, "done");
  assert.equal(second.rest, "");
});

test("client parses real SSE events progressively and survives malformed events", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    res.write("event: chunk\ndata: {\"text\":\"Approve\"}\n\n");
    res.write("event: chunk\ndata: NOT_JSON\n\n");
    setTimeout(() => {
      res.write("event: done\ndata: {\"text\":\"Approve\",\"tone\":\"english\",\"facts\":{\"amountINR\":500}}\n\n");
      res.end();
    }, 15);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const chunks: string[] = [];
  const errors: string[] = [];
  let doneText = "";
  await streamChat({
    baseUrl,
    sessionId: "test-sse",
    message: "hello",
    tone: "english",
    onChunk: (text) => chunks.push(text),
    onError: (code) => errors.push(code),
    onDone: (payload) => {
      doneText = payload.text;
    },
  });

  assert.deepEqual(chunks, ["Approve"]);
  assert.deepEqual(errors, ["MALFORMED_SSE"]);
  assert.equal(doneText, "Approve");
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
