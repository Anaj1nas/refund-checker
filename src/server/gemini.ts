import { GoogleGenerativeAI } from "@google/generative-ai";
import { buildSystemInstruction, wrapCustomerMessage, type Tone } from "../prompt.js";
import type { RefundFacts } from "../rules.js";
import type { HistoryEntry } from "./session.js";

// Default is unchanged from the original project. The optional env override
// lets a user switch models if the default is temporarily unavailable.
export const MODEL_NAME = process.env.GEMINI_MODEL?.trim() || "gemini-3.1-flash-lite";
export const TEMPERATURE = 0.2;

export type TextChunk = { text: () => string };
export type StreamResult = { stream: AsyncIterable<TextChunk> };

export type StreamRequest = {
  message: string;
  tone: Tone;
  facts: RefundFacts;
  history: HistoryEntry[];
  signal?: AbortSignal;
};

export interface GeminiStreamer {
  stream(request: StreamRequest): Promise<StreamResult>;
}

/**
 * Adapter around the existing Gemini SDK. The model and temperature are kept
 * exactly as in the original project. Streaming uses the SDK's native
 * sendMessageStream() - no word-splitting or simulated typing.
 */
export function createGeminiStreamer(apiKey: string, sopText: string): GeminiStreamer {
  const genAI = new GoogleGenerativeAI(apiKey);

  return {
    async stream({ message, tone, facts, history, signal }: StreamRequest): Promise<StreamResult> {
      const model = genAI.getGenerativeModel({
        model: MODEL_NAME,
        systemInstruction: buildSystemInstruction(sopText, tone, facts),
        generationConfig: { temperature: TEMPERATURE },
      });
      const chat = model.startChat({
        history: history.map((entry) => ({
          role: entry.role,
          parts: [{ text: entry.text }],
        })),
      });
      return chat.sendMessageStream(wrapCustomerMessage(message), signal ? { signal } : undefined);
    },
  };
}
