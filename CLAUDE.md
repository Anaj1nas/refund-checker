# CLAUDE.md — Project instructions for AI coding agents

This file is the current instruction set for work on this repository. It supersedes the outdated parts of `AGENTS.md` (which was written for the earlier single-file Python tool).

## Source of truth

- **`Cafe refund SOP (1).pdf`** is the only source for refund policy.
- Verified rules: within **7 days**, **bill required**, **opened item = no refund**, **above ₹500 → manager approval** (exactly ₹500 is *not* above it), refund returned via the original method (cash or UPI).
- Never invent rules, deadlines, exceptions or approvals. If the SOP has no answer, use: "I cannot confirm this from the Cafe Refund SOP. Please contact the manager."
- `refund.py` is a legacy CLI tool and has been corrected to ₹500. The primary deliverable is now the Node.js/React Ink app in `src/`.

## Architecture

- `src/index.tsx` — loads `.env` keys and the SOP PDF, starts the local HTTP server, renders Ink UI.
- `src/server/index.ts` — genuine SSE endpoint `POST /api/chat/stream`, plus `/api/chat/clear`, `/api/email` and `/api/health`. Emits `chunk`, `done`, `error` events. Never exposes API keys.
- `src/server/gemini.ts` — Gemini adapter; default model `gemini-3.1-flash-lite`, temperature `0.2`; native `sendMessageStream()`. Optional `GEMINI_MODEL` env override exists because the default can return 503 during high demand. Preserve defaults unless the user asks otherwise.
- `src/server/email.ts` — Resend API sender for decision emails (`RESEND_API_KEY`, `SENDER_EMAIL`/`SENDER_MAIL`, `MANAGER_EMAIL`).
- `src/server/session.ts` — in-memory conversation history, extracted facts, pending decision email state, history trimming, busy lock.
- `src/client/sse.ts` — SSE framing parser, progressive streaming client, `/api/email` client.
- `src/components/App.tsx` — Ink UI, slash commands, and interactive email step after a decision.
- `src/prompt.ts` — system instruction, tone styles, injection defences, decision JSON instruction.
- `src/decision.ts` — AI decision JSON contract, streaming splitter, SOP validation, email validation.
- `src/rules.ts` — pure decisions, detail extraction, structured assessment.
- `src/sop.ts` — PDF loading and verification.

## Decision email workflow

- Gemini appends `DECISION_JSON:{...}` after its human-readable reply (`decision`, `facts`, `reasons`). The server strips it from streamed chunks, validates it against the pure SOP decision, and sends the result in the SSE `done` event.
- `REJECT`: the UI tells the customer "Your refund has been rejected." No email is sent.
- `APPROVE`: the UI asks for the customer email; `POST /api/email` sends an approval email with all refund details via Resend.
- `ASK_MANAGER`: the UI asks for the customer email; `POST /api/email` sends all details to `MANAGER_EMAIL` and sends the customer "Your refund message has been sent to the manager. Please wait for the approval or decline."

## Rules for changes

1. Do not delete or overwrite the SOP PDF. Do not commit it or `.env`.
2. Keep all API keys server-side; never log or print `GEMINI_API_KEY` or `RESEND_API_KEY`.
3. Commands must be handled locally, never forwarded to Gemini.
4. Tone changes wording only; SOP text and decisions stay fixed.
5. Do not fake streaming. Chunks must come from real SSE events backed by Gemini streaming.
6. On cancellation or error, discard partial answers and free the busy lock.
7. Keep tests passing: `npm.cmd test` and `node node_modules/typescript/bin/tsc --noEmit`.
8. Windows: use `npm.cmd`, not `npm.ps1`.

## Verification checklist

- `npm.cmd test` — all tests green.
- `node node_modules/typescript/bin/tsc --noEmit` — no type errors.
- `npm.cmd run start` — Ink UI starts without exposing the key.
- Check `git status --short` before any commit: no `.env`, no `.pdf`.
