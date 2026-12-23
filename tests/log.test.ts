import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { appendLog, formatDate } from "../src/server/log.js";

const LOG_DIR = path.resolve(process.cwd(), "logs");

describe("log utility", () => {
  it("formats date as YYYY-MM-DD", () => {
    assert.match(formatDate(new Date(2026, 11, 23)), /^2026-12-23$/);
  });

  it("appends a log line to the date file", () => {
    const before = new Date();
    appendLog("DECISION", "Test decision", { decision: "APPROVE" });
    const file = path.join(LOG_DIR, `${formatDate(before)}.txt`);
    assert.equal(fs.existsSync(file), true);
    const content = fs.readFileSync(file, "utf8");
    assert.match(content, /\[DECISION\]/);
    assert.match(content, /Test decision/);
    assert.match(content, /APPROVE/);
    // cleanup the line we just wrote? keep simple: remove file if only our line
    const lines = content.trim().split(/\r?\n/).filter(Boolean);
    const remaining = lines.filter(l => !l.includes("Test decision"));
    if (remaining.length === 0) fs.unlinkSync(file);
    else fs.writeFileSync(file, remaining.join("\n") + "\n", "utf8");
  });
});
