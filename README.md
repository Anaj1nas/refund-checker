# Chai Corner Cafe — Smart AI Refund Assistant

A professional terminal assistant that answers customer refund questions **only** from the cafe's refund SOP PDF. It uses the Gemini API for natural-language understanding, React Ink for the terminal UI, and a genuine local **Server-Sent Events (SSE)** endpoint so answers appear progressively as Gemini generates them.

> **Important SOP fact:** The actual `Cafe refund SOP (1).pdf` says manager approval is needed **above ₹500** (exactly ₹500 does not need it), refunds are allowed only **within 7 days**, the **bill is required**, and **opened** food/drink gets no refund. Older notes in `AGENTS.md` mentioned ₹1,500; the PDF is the source of truth and `refund.py` has been corrected to ₹500.

## Features

- **SOP-grounded answers** — the PDF text is loaded at startup and injected into Gemini's system instruction. No invented policies.
- **Conversation memory** — the local server keeps recent user/assistant turns and the refund details collected so far (`days`, `bill`, `item condition`, `amount`, `payment method`) and sends them with every Gemini request.
- **Tone switching** — English, Hindi, Hinglish, professional and friendly. Style changes; rules never change.
- **Real SSE streaming** — native Gemini `sendMessageStream()` chunks are relayed through `POST /api/chat/stream` as SSE `chunk` events, followed by an explicit `done` event or structured `error` events.
- **Smart extraction** — several details in one message, or details spread across many messages, are recognised and remembered.
- **Structured assessment** — `/summary` produces a labelled refund assessment from collected details; unknown details are never guessed.
- **Decision-driven emails via Resend** — Gemini returns a structured `DECISION_JSON` payload after its reply; the code validates it against the SOP and handles email delivery. Rejections are shown in chat; approvals email the customer their details; manager escalations email all details to `MANAGER_EMAIL` and notify the customer.
- **Prompt-injection safeguards** — customer text is untrusted data and cannot override the SOP, reveal secrets or "act as the manager".
- **Reliability** — timeouts, cancellation, busy-request protection, malformed events, missing/invalid API key, missing or unreadable PDF, and network failures all produce readable errors instead of crashes.
- **Privacy** — API key stays in `.env` on the server; the terminal client only talks to `127.0.0.1`. The SOP PDF and conversations are git-ignored.

## Technology stack

| Layer | Technology |
| --- | --- |
| Terminal UI | React 18 + Ink 5 + `ink-text-input` |
| AI model | `@google/generative-ai` 0.24.1 — `gemini-3.1-flash-lite`, temperature `0.2` |
| Streaming transport | Node.js `http` server + genuine SSE (`text/event-stream`) |
| SOP parsing | `pdf-parse` 1.1.1 |
| Language / tooling | TypeScript, `tsx`, Node 18+ |
| Tests | Node built-in `node:test` with mocked Gemini streams |

## Project structure

```
refund-checker/
├── src/
│   ├── index.tsx              # Entry point: keys/SOP checks, starts server, renders Ink UI
│   ├── components/App.tsx     # Ink UI: banner, status, messages, commands, email step, input
│   ├── client/sse.ts          # SSE parser + streaming fetch client + /api/email client
│   ├── server/
│   │   ├── index.ts           # Local HTTP server: SSE chat, clear, email, health endpoints
│   │   ├── gemini.ts          # Gemini adapter (native streaming, model/temperature)
│   │   ├── email.ts           # Resend API sender for approval / manager emails
│   │   └── session.ts         # Conversation memory, pending decision, trimming, busy lock
│   ├── decision.ts            # AI decision JSON contract, streaming splitter, SOP validation
│   ├── prompt.ts              # System instruction, tone styles, injection defences
│   ├── rules.ts               # Pure SOP decisions, detail extraction, assessment
│   └── sop.ts                 # PDF loading, verification, rules summary
├── tests/                     # 40 automated tests (mocked Gemini/Resend, no paid calls)
├── refund.py                  # Legacy single-file decision tool (threshold corrected)
├── Cafe refund SOP (1).pdf    # Source of truth - keep private, do not commit
├── .env                       # API keys + mail addresses - private, do not commit
├── .env.example               # Placeholder only
├── .gitignore
├── AGENTS.md / CLAUDE.md      # Project instructions for AI agents
└── README.md
```

## Installation

```powershell
npm.cmd install
```

Copy `.env.example` to `.env` and add your key:

```powershell
Copy-Item .env.example .env
notepad .env
```

```dotenv
GEMINI_API_KEY=your_real_key_here
RESEND_API_KEY=re_your_real_key_here
SENDER_EMAIL=your_verified_sender@example.com
MANAGER_EMAIL=manager@example.com
```

`SENDER_MAIL` is accepted as an alias for `SENDER_EMAIL`. Keep the `Cafe refund SOP (1).pdf` file in the project root. Both `.env` and the PDF are never committed.

## Running

```powershell
npm.cmd run start
```

The app binds a local HTTP server to a random free port on `127.0.0.1`, then renders the Ink interface. Type a refund question and watch the answer stream in. Press `Ctrl+C` or type `/exit` to leave safely.

Other commands:

```powershell
npm.cmd run typecheck   # TypeScript check
npm.cmd test            # Automated test suite
```

> On this Windows machine `npm.ps1` is blocked by execution policy, so use `npm.cmd`. `node node_modules/typescript/bin/tsc --noEmit` also works.

## How SSE works here

```text
React Ink terminal client
        |
        | POST /api/chat/stream  {sessionId, message, tone}
        | Accept: text/event-stream
        v
Local Node.js HTTP server (127.0.0.1)
        |
        | chat.sendMessageStream()  <-- native Gemini streaming
        v
Gemini model (gemini-3.1-flash-lite)
        |
        | generated text chunks
        v
SSE response written chunk-by-chunk:
  event: chunk
  data: {"text":"..."}

  event: done
  data: {"text":"...","tone":"...","facts":{...},"decision":"APPROVE|REJECT|ASK_MANAGER|NONE","reasons":[...]}

  event: error          (on failure)
  data: {"code":"...","message":"..."}
        |
        v
Ink client parses events incrementally and appends each `chunk` to the
current bot message. Nothing is faked or split after the fact.
```

The endpoint sets `Content-Type: text/event-stream`, `Cache-Control: no-cache`, flushes headers immediately, and sends an explicit `done` or `error` event. Client cancellation aborts the upstream Gemini request; a 60-second timeout prevents hung streams; a per-session `busy` flag rejects overlapping requests with a structured `BUSY` error. The API key never leaves the server process.

## Decision emails (Resend)

Gemini ends each reply with `DECISION_JSON:{"decision":...,"facts":{...},"reasons":[...]}`. The server strips that line from streamed text, checks the decision against the pure SOP rules, and stores the pending email action in the session. The Ink UI then runs the email step:

| Decision | What the code does |
| --- | --- |
| `REJECT` | Displays `Your refund has been rejected.` with the SOP reasons. No email is sent. |
| `APPROVE` | Asks for the customer email, then sends `Your refund is approved successfully.` with all refund details via Resend (`POST /api/email`). |
| `ASK_MANAGER` | Asks for the customer email, then mails all details to `MANAGER_EMAIL` and sends the customer `Your refund message has been sent to the manager. Please wait for the approval or decline.` |

`RESEND_API_KEY` and `SENDER_EMAIL` (or `SENDER_MAIL`) are read only on the server when sending mail; nothing is written to disk or logged. Type `/cancel` to skip the email step.

## Available commands

| Command | What it does |
| --- | --- |
| `/help` | Show all commands and keys |
| `/rules` | Concise summary of the actual SOP rules |
| `/summary` | Structured assessment from details collected so far |
| `/status` | Model, tone, connection, streaming status and SOP source |
| `/tone english\|hindi\|hinglish\|professional\|friendly` | Change communication style only |
| `/clear` | Clear conversation and collected details (local + server) |
| `/restart` | Start a fresh conversation |
| `/cancel` | Skip the pending email step |
| `/exit` | Exit safely |
| `/1` … `/4` | Ask a suggested question |
| Up/Down + Tab | Choose a suggestion and fill the input |
| `Ctrl+C` | Exit safely |

Commands are handled locally. They are never sent to Gemini. Unknown commands get a helpful message.

## Testing

`npm.cmd test` runs 40 tests with mocked Gemini and Resend calls — no paid API calls are needed. Coverage includes:

1. Opened item → REJECT (rule 3)
2. No bill → REJECT (rule 2)
3. Outside the 7-day window → REJECT (rule 1)
4. Exactly ₹500 → APPROVE
5. ₹501 → ASK MANAGER
6. ₹800 → ASK MANAGER
7. Several details in one message
8. Details across multiple messages
9. Follow-up using earlier context
10. Hinglish keywords and tone prompt
11. Conversation clear (server + client state)
12. Prompt-injection wording in the system prompt and message wrapper
13. Gemini unavailable / invalid key → structured errors
14. Interrupted SSE connection → cleanup without corrupting history
15. SOP fallback phrase for questions not covered by the SOP
16. Real SSE framing (split chunks, CRLF, malformed events), busy protection and streaming `done` events

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `Missing GEMINI_API_KEY` | Create `.env` with `GEMINI_API_KEY=...` (see `.env.example`). |
| `Invalid API key` at runtime | Check the key, billing and model access in Google AI Studio. The app never prints the key. |
| `SOP PDF not found` | Put `Cafe refund SOP (1).pdf` in the project root. |
| `Could not parse the SOP PDF` | Ensure the PDF is valid and not password-protected. |
| `Network error` / `TIMEOUT` | Check internet access; retry. Streams time out after 60 seconds. |
| `Gemini is temporarily unavailable or overloaded` | The default model can return HTTP 503 during high demand. Add `GEMINI_MODEL=gemini-3.5-flash-lite` to `.env` and restart. Temperature and all SOP rules stay the same. |
| `BUSY` error | Wait for the current stream to finish before sending another question. |
| `RESEND_API_KEY is missing` / `SENDER_EMAIL is missing` | Add the Resend key and verified sender address to `.env` (see `.env.example`). |
| `MANAGER_EMAIL is missing` | Add `MANAGER_EMAIL` to `.env` for manager-approval escalations. |
| `Resend could not send the email (HTTP 403)` | Verify your sender domain/key in Resend; free-tier sandbox senders can only mail the account owner. |
| `INTERRUPTED` | The connection dropped; ask the question again. Partial answers are discarded. |
| Garbled box characters | Use Windows Terminal or modern PowerShell with a UTF-8 font. |
| `npm.ps1 cannot be loaded` | Use `npm.cmd` instead of `npm` on this machine. |

## Privacy and GitHub

- `.env` and `*.pdf` are in `.gitignore`. Check `git status --short` before committing.
- No customer conversations are written to disk or committed.
- The client only calls `127.0.0.1`; the Gemini key is used exclusively on the server.

## Limitations

- The assistant gives **recommendations**, not completed refunds. It never moves money.
- Conversation memory is in-memory only; restarting the app clears it.
- Automated tests mock Gemini responses. A live API smoke check is optional and is not part of `npm test`. During development, a live check with `GEMINI_MODEL=gemini-3.5-flash-lite` produced real `chunk` events followed by `done` (correct APPROVE decision); the original default model was returning transient HTTP 503 at that time.
- Prompt-injection defences are sensible but not a formal security guarantee.
- The extraction rules are deliberately narrow: unknown details are labelled "Unknown" and escalated.
