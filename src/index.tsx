import "dotenv/config";
import React from "react";
import { render } from "ink";
import App from "./components/App.js";
import { readSop, verifySopFacts } from "./sop.js";
import { createGeminiStreamer, MODEL_NAME, TEMPERATURE } from "./server/gemini.js";
import { startServer } from "./server/index.js";

async function main(): Promise<void> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    console.error(
      [
        "Missing GEMINI_API_KEY.",
        "Create a .env file in the project root with:",
        "  GEMINI_API_KEY=your_key_here",
        "",
        "Then run: npm.cmd run start",
      ].join("\n")
    );
    process.exit(1);
  }

  let sop;
  try {
    sop = await readSop();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const warnings = verifySopFacts(sop.text);

  // The API key stays here on the server; the Ink client only talks to localhost.
  const streamer = createGeminiStreamer(apiKey, sop.text);
  const running = await startServer({ streamer });
  const sessionId = `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  if (!process.stdin.isTTY) {
    await new Promise<void>((resolve) => running.server.close(() => resolve()));
    console.error(
      "This assistant needs an interactive terminal for its input area. " +
        "Run 'npm.cmd run start' in Windows Terminal or PowerShell."
    );
    process.exit(1);
  }

  const { waitUntilExit } = render(
    <App
      baseUrl={running.baseUrl}
      sessionId={sessionId}
      sopFileName={sop.fileName}
      sopWarnings={warnings}
      modelName={MODEL_NAME}
      temperature={TEMPERATURE}
    />
  );

  await waitUntilExit();
  await new Promise<void>((resolve) => running.server.close(() => resolve()));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
