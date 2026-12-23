import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import TextInput from "ink-text-input";
import { clearSession, sendDecisionEmail, streamChat } from "../client/sse.js";
import { isValidEmail } from "../decision.js";
import { isTone, TONE_LABELS, TONES, type Tone } from "../prompt.js";
import { buildAssessment, extractFacts, formatINR, missingRequiredFacts, type RefundFacts } from "../rules.js";
import { sopRulesSummary } from "../sop.js";

const SUGGESTIONS = [
  "Hi, I need a refund but I don't know what to do.",
  "I bought a drink 2 days ago, have the bill, it is unopened, and it cost Rs.400. Can I get a refund?",
  "I paid Rs.800 by UPI 3 days ago, have the bill, unopened. What happens?",
  "I lost my bill but want a refund for a Rs.200 coffee bought today.",
];

const WELCOME_TEXT =
  "Hello! Welcome to Chai Corner Cafe. How can I help you today? If you need a refund, just say hi or tell me what happened - I'll ask the questions needed.";

type EmailAction = "APPROVE" | "ASK_MANAGER";

type UiRole = "user" | "bot" | "system";
type UiMessage = {
  id: number;
  role: UiRole;
  text: string;
  pending?: boolean;
  streaming?: boolean;
};

type AppProps = {
  baseUrl: string;
  sessionId: string;
  sopFileName: string;
  sopWarnings: string[];
  modelName: string;
  temperature: number;
};

type Status =
  | "Ready"
  | "Waiting for first chunk"
  | "Streaming"
  | "Sending email"
  | "Error"
  | "Clearing";

function useTerminalSize() {
  const { stdout } = useStdout();
  const [size, setSize] = useState({
    columns: stdout.columns ?? 80,
    rows: stdout.rows ?? 24,
  });
  useEffect(() => {
    const update = () =>
      setSize({ columns: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
    stdout.on("resize", update);
    return () => {
      stdout.off("resize", update);
    };
  }, [stdout]);
  return size;
}

function decisionColor(text: string): string {
  const upper = text.toUpperCase();
  if (upper.includes("REJECT") || upper.includes("NO REFUND")) return "red";
  if (upper.includes("ASK MANAGER") || upper.includes("MANAGER REVIEW")) return "yellow";
  if (upper.includes("APPROVE")) return "green";
  return "white";
}

function roleLabel(role: UiRole): string {
  if (role === "user") return "You";
  if (role === "bot") return "Assistant";
  return "System";
}

function roleColor(role: UiRole): string {
  if (role === "user") return "green";
  if (role === "bot") return "cyan";
  return "magenta";
}

function rolePrefix(role: UiRole): string {
  if (role === "user") return "> ";
  if (role === "bot") return "* ";
  return "! ";
}

type FactItem = { label: string; value: string; known: boolean };

function factItems(facts: RefundFacts): FactItem[] {
  return [
    {
      label: "Days since purchase",
      value: facts.daysSincePurchase === undefined ? "needed" : String(facts.daysSincePurchase),
      known: facts.daysSincePurchase !== undefined,
    },
    {
      label: "Bill shown",
      value: facts.hasBill === undefined ? "needed" : facts.hasBill ? "Yes" : "No",
      known: facts.hasBill !== undefined,
    },
    {
      label: "Item opened",
      value: facts.isOpened === undefined ? "needed" : facts.isOpened ? "Opened" : "Unopened",
      known: facts.isOpened !== undefined,
    },
    {
      label: "Amount (Rs.)",
      value: facts.amountINR === undefined ? "needed" : formatINR(facts.amountINR),
      known: facts.amountINR !== undefined,
    },
    {
      label: "Payment method",
      value: facts.paymentMethod === undefined ? "needed" : facts.paymentMethod.toUpperCase(),
      known: facts.paymentMethod !== undefined,
    },
  ];
}

export default function App({
  baseUrl,
  sessionId,
  sopFileName,
  sopWarnings,
  modelName,
  temperature,
}: AppProps) {
  const { exit } = useApp();
  const { columns, rows } = useTerminalSize();
  const [messages, setMessages] = useState<UiMessage[]>([
    {
      id: 1,
      role: "bot",
      text: WELCOME_TEXT,
    },
  ]);
  const [input, setInput] = useState("");
  const [tone, setTone] = useState<Tone>("english");
  const [status, setStatus] = useState<Status>("Ready");
  const [showSuggestions, setShowSuggestions] = useState(true);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [pendingEmail, setPendingEmail] = useState<EmailAction | null>(null);
  const pendingEmailRef = useRef<EmailAction | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const idRef = useRef(2);
  const factsRef = useRef<RefundFacts>({});
  const [factsSnapshot, setFactsSnapshot] = useState<RefundFacts>({});
  const [dots, setDots] = useState("");

  const setBusyState = useCallback((value: boolean) => {
    busyRef.current = value;
    setBusy(value);
  }, []);

  useEffect(() => {
    if (!busy && status !== "Waiting for first chunk" && status !== "Streaming") {
      setDots("");
      return;
    }
    const timer = setInterval(() => {
      setDots((prev) => (prev.length >= 3 ? "" : `${prev}.`));
    }, 350);
    return () => clearInterval(timer);
  }, [busy, status]);

  const setPendingEmailState = useCallback((value: EmailAction | null) => {
    pendingEmailRef.current = value;
    setPendingEmail(value);
  }, []);

  const addMessage = useCallback((role: UiRole, text: string, extras: Partial<UiMessage> = {}) => {
    const id = idRef.current++;
    setMessages((prev) => [...prev, { id, role, text, ...extras }]);
    return id;
  }, []);

  const patchMessage = useCallback((id: number, patch: Partial<UiMessage>) => {
    setMessages((prev) => prev.map((message) => (message.id === id ? { ...message, ...patch } : message)));
  }, []);

  const handleEmailSubmit = useCallback(
    async (email: string) => {
      addMessage("user", email);
      setInput("");
      if (!isValidEmail(email)) {
        addMessage("system", "That does not look like a valid email address. Please enter a valid email, or type /cancel.");
        return;
      }
      setBusyState(true);
      setStatus("Sending email");
      try {
        const result = await sendDecisionEmail(baseUrl, sessionId, email);
        if (result.ok) {
          addMessage("system", result.message);
          setPendingEmailState(null);
          setStatus("Ready");
        } else {
          addMessage("system", `Email step failed: ${result.error} Please re-enter your email or type /cancel.`);
          setStatus("Error");
        }
      } finally {
        setBusyState(false);
      }
    },
    [addMessage, baseUrl, sessionId, setBusyState, setPendingEmailState]
  );

  const submit = useCallback(
    async (rawValue: string) => {
      const trimmed = rawValue.trim();
      if (!trimmed || busyRef.current) return;

      const lowerTrimmed = trimmed.toLowerCase();
      if (pendingEmailRef.current) {
        if (lowerTrimmed === "/cancel") {
          addMessage("user", trimmed);
          setInput("");
          setPendingEmailState(null);
          addMessage("system", "Email step cancelled. No email was sent.");
          return;
        }
        const allowedCommands = ["/exit", "/quit", "/clear", "/restart", "/help", "/status"];
        if (trimmed.startsWith("/") && !allowedCommands.includes(lowerTrimmed)) {
          addMessage("system", "Please enter your email address, or type /cancel to skip this step.");
          setInput("");
          return;
        }
        if (!trimmed.startsWith("/") && !["exit", "quit"].includes(lowerTrimmed)) {
          await handleEmailSubmit(trimmed);
          return;
        }
      }

      if (trimmed.startsWith("/") || ["exit", "quit"].includes(lowerTrimmed)) {
        await handleCommand(trimmed);
        return;
      }

      addMessage("user", trimmed);
      setInput("");
      factsRef.current = extractFacts(trimmed, factsRef.current);
      setFactsSnapshot({ ...factsRef.current });
      const placeholderId = addMessage("bot", "", { pending: true });
      setBusyState(true);
      setStatus("Waiting for first chunk");
      setShowSuggestions(false);

      const controller = new AbortController();
      abortRef.current = controller;
      let gotChunk = false;
      let finished = false;

      const finish = (nextStatus: Status) => {
        if (finished) return;
        finished = true;
        setBusyState(false);
        abortRef.current = null;
        setStatus(nextStatus);
      };

      try {
        await streamChat({
          baseUrl,
          sessionId,
          message: trimmed,
          tone,
          signal: controller.signal,
          onChunk: (text) => {
            if (!gotChunk) {
              gotChunk = true;
              setStatus("Streaming");
              patchMessage(placeholderId, { pending: false, streaming: true });
            }
            setMessages((prev) =>
              prev.map((message) =>
                message.id === placeholderId ? { ...message, text: message.text + text } : message
              )
            );
          },
          onDone: ({ text, decision, reasons, decisionJsonMissing }) => {
            patchMessage(placeholderId, { text: text.trim() || "(No response from model.)", pending: false, streaming: false });
            finish("Ready");
            if (decision === "REJECT") {
              addMessage(
                "bot",
                "Your refund has been rejected." +
                  (reasons?.length ? ` ${reasons.join(" ")}` : "") +
                  " No refund will be processed."
              );
            } else if (decision === "APPROVE") {
              setPendingEmailState("APPROVE");
              addMessage(
                "system",
                "Decision: APPROVE. Please enter your email address below so we can email you the approval details. Type /cancel to skip."
              );
            } else if (decision === "ASK_MANAGER") {
              setPendingEmailState("ASK_MANAGER");
              addMessage(
                "system",
                "Decision: ASK MANAGER. Please enter your email address below so we can send all details to the manager and notify you. Type /cancel to skip."
              );
            } else {
              const missing = missingRequiredFacts(factsRef.current);
              if (missing.length > 0 && /manager|escalat|contact|approval/i.test(text)) {
                addMessage(
                  "system",
                  `I can't start the manager-email step yet because required SOP details are missing: ${missing.join(", ")}. Please answer those questions so I can confirm the decision.`
                );
              } else if (decisionJsonMissing) {
                addMessage(
                  "system",
                  "Could not read the structured decision from the assistant. Please ask again so the email step can run."
                );
              }
            }
          },
          onError: (code, message) => {
            patchMessage(placeholderId, {
              text: `Error (${code}): ${message}`,
              pending: false,
              streaming: false,
            });
            finish("Error");
          },
        });
      } catch (error) {
        if (controller.signal.aborted) {
          patchMessage(placeholderId, {
            text: "(Request cancelled.)",
            pending: false,
            streaming: false,
          });
          finish("Ready");
        } else {
          const message = error instanceof Error ? error.message : String(error);
          patchMessage(placeholderId, {
            text: `Error (STREAM_ERROR): ${message}`,
            pending: false,
            streaming: false,
          });
          finish("Error");
        }
      } finally {
        // Safety net: never leave the UI stuck if the stream ends unexpectedly.
        if (!finished) {
          patchMessage(placeholderId, { pending: false, streaming: false });
          if (controller.signal.aborted) {
            patchMessage(placeholderId, {
              text: "(Request cancelled.)",
              pending: false,
              streaming: false,
            });
            finish("Ready");
          } else {
            finish("Error");
            addMessage("system", "The response stream ended unexpectedly. You can type again or use /status.");
          }
        }
      }
    },
    [
      addMessage,
      baseUrl,
      handleEmailSubmit,
      patchMessage,
      sessionId,
      setBusyState,
      setPendingEmailState,
      tone,
    ]
  );

  const resetConversation = useCallback(
    async (restart: boolean) => {
      abortRef.current?.abort();
      setBusyState(false);
      setPendingEmailState(null);
      setStatus("Clearing");
      const ok = await clearSession(baseUrl, sessionId);
      factsRef.current = {};
      setFactsSnapshot({});
      setMessages([
        {
          id: idRef.current++,
          role: "bot",
          text: restart ? `Fresh conversation started. ${WELCOME_TEXT}` : `Conversation cleared. ${WELCOME_TEXT}`,
        },
      ]);
      setInput("");
      setShowSuggestions(true);
      setSuggestionIndex(0);
      setStatus(ok ? "Ready" : "Error");
      if (!ok) addMessage("system", "Could not reach the local server to clear its session.");
    },
    [addMessage, baseUrl, sessionId, setBusyState, setPendingEmailState]
  );

  async function handleCommand(trimmed: string): Promise<void> {
    const lower = trimmed.toLowerCase().trim();

    if (["exit", "/exit", "quit", "/quit"].includes(lower)) {
      addMessage("user", trimmed);
      addMessage("bot", "Goodbye. Thank you for visiting Chai Corner Cafe.");
      setInput("");
      abortRef.current?.abort();
      setTimeout(() => exit(), 100);
      return;
    }

    if (lower === "/help") {
      addMessage(
        "system",
        [
          "Commands:",
          "  /help              Show this help",
          "  /rules             Concise summary of the actual SOP rules",
          "  /summary           Structured refund assessment from details collected so far",
          "  /status            Model, tone, connection and streaming status",
          "  /tone <name>       english | hindi | hinglish | professional | friendly",
          "  /clear             Clear the conversation and collected details",
          "  /restart           Start a fresh conversation",
          "  /cancel            Skip the pending email step",
          "  /exit              Exit safely",
          "  /1 ... /4          Ask a suggested question",
          "",
          "Keys: Up/Down choose a suggestion, Tab fills the input, Ctrl+C exits.",
          "Commands are handled locally and are never sent to Gemini.",
          "When a decision needs email, type your address to send it via Resend.",
        ].join("\n")
      );
      setInput("");
      return;
    }

    if (lower === "/rules" || lower === "/sop") {
      addMessage("system", `SOP rules (source: ${sopFileName}):\n\n${sopRulesSummary()}`);
      setInput("");
      return;
    }

    if (lower === "/summary") {
      addMessage("system", buildAssessment(factsRef.current).text);
      setInput("");
      return;
    }

    if (lower === "/status") {
      addMessage(
        "system",
        [
          `Model: ${modelName} (temperature ${temperature})`,
          `Tone: ${TONE_LABELS[tone]}`,
          `Connection: local SSE server at ${baseUrl}`,
          `Streaming status: ${status}`,
          `Conversation: ${messages.length} shown message(s), session ${sessionId.slice(0, 18)}...`,
          `Email step: ${pendingEmail ? `awaiting customer email (${pendingEmail})` : "none"}`,
          `SOP source: ${sopFileName}`,
        ].join("\n")
      );
      setInput("");
      return;
    }

    if (lower === "/clear" || lower === "/restart") {
      await resetConversation(lower === "/restart");
      return;
    }

    if (lower === "/tone" || lower.startsWith("/tone ")) {
      const arg = lower.slice("/tone".length).trim();
      if (!arg) {
        addMessage("system", `Current tone: ${TONE_LABELS[tone]}.\nUse /tone <name>. Available: ${TONES.join(", ")}.`);
      } else if (isTone(arg)) {
        const nextTone = arg as Tone;
        setTone(nextTone);
        addMessage("system", `Tone changed to ${TONE_LABELS[nextTone]}. Refund rules and decisions are unchanged.`);
      } else {
        addMessage("system", `Unknown tone "${arg}". Available tones: ${TONES.join(", ")}.`);
      }
      setInput("");
      return;
    }

    const suggestionMatch = lower.match(/^\/([1-4])$/);
    if (suggestionMatch) {
      setInput("");
      await submit(SUGGESTIONS[Number(suggestionMatch[1]) - 1]);
      return;
    }

    addMessage("system", `Unknown command "${trimmed}". Type /help to see available commands.`);
    setInput("");
  }

  useInput((keyInput, key) => {
    if (key.ctrl && keyInput.toLowerCase() === "c") {
      abortRef.current?.abort();
      setTimeout(() => exit(), 50);
      return;
    }
    if (key.escape && busyRef.current) {
      abortRef.current?.abort();
      return;
    }
    if (busyRef.current) return;
    if (key.upArrow) {
      setSuggestionIndex((index) => (index <= 0 ? SUGGESTIONS.length - 1 : index - 1));
      setShowSuggestions(true);
    } else if (key.downArrow) {
      setSuggestionIndex((index) => (index >= SUGGESTIONS.length - 1 ? 0 : index + 1));
      setShowSuggestions(true);
    } else if (key.tab) {
      setInput(SUGGESTIONS[suggestionIndex]);
      setShowSuggestions(false);
    }
  });

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const displayStatus = pendingEmail ? "Awaiting email" : status;
  const width = Math.max(40, columns - 2);
  const divider = "=".repeat(Math.min(width, 100));
  const thinDivider = "-".repeat(Math.min(width, 100));
  const visibleCount = Math.max(4, rows - (showSuggestions ? 28 : 18));
  const visibleMessages = messages.slice(-visibleCount);
  const facts = factItems(factsSnapshot);
  const knownCount = facts.filter((item) => item.known).length;
  const statusColor = displayStatus === "Error" ? "red" : displayStatus === "Ready" ? "green" : "yellow";
  const inputPlaceholder = pendingEmail
    ? "Enter your email address, or /cancel"
    : busy
      ? ""
      : knownCount === 0
        ? "Say hi, or tell me what happened with your refund..."
        : "Answer the questions, or type /help";

  return (
    <Box flexDirection="column" paddingX={1} paddingBottom={1}>
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
        <Text color="cyan" bold>
          {"CHAI CORNER CAFE  -  SMART AI REFUND ASSISTANT"}
        </Text>
        <Text dimColor>{"Hello! Grounded in the Cafe Refund SOP. Recommendations only (no money moved)."}</Text>
        <Text>
          <Text dimColor>{"Model: "}</Text>
          <Text color="blue">{modelName}</Text>
          <Text dimColor>{` (temp ${temperature})  |  Tone: `}</Text>
          <Text color="magenta">{TONE_LABELS[tone]}</Text>
          <Text dimColor>{"  |  Status: "}</Text>
          <Text color={statusColor}>{`${displayStatus}${busy || status === "Waiting for first chunk" ? dots : ""}`}</Text>
        </Text>
        <Text dimColor>{`SOP: ${sopFileName}  |  /help /rules /summary /status /tone /clear /restart /cancel /exit`}</Text>
      </Box>

      <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor="gray" paddingX={1}>
        <Text color="magenta" bold>{`Refund details checklist (${knownCount}/5 collected)`}</Text>
        <Text>
          {facts.map((item, index) => (
            <Text key={item.label}>
              <Text color={item.known ? "green" : "yellow"}>{item.known ? "[x] " : "[ ] "}</Text>
              <Text color={item.known ? "white" : "gray"}>{`${item.label}: ${item.value}`}</Text>
              {index < facts.length - 1 ? <Text dimColor>{"  "}</Text> : null}
            </Text>
          ))}
        </Text>
        <Text dimColor>{"Tip: answer in one message or step by step. I will only ask what is still missing."}</Text>
        {sopWarnings.length > 0 && <Text color="yellow">{"Warning: " + sopWarnings.join(" ")}</Text>}
        {pendingEmail && (
          <Text color="yellow">
            {pendingEmail === "APPROVE"
              ? "Approved: enter your email below for the approval details (/cancel to skip)."
              : "Manager review: enter your email below so we can notify manager and you (/cancel to skip)."}
          </Text>
        )}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>{thinDivider}</Text>
      </Box>

      {showSuggestions && messages.length <= 3 && (
        <Box flexDirection="column" marginBottom={1}>
          <Text color="magenta" bold>{"Suggested questions (Up/Down + Tab, or type /1-/4):"}</Text>
          {SUGGESTIONS.map((suggestion, index) => (
            <Text key={index} color={index === suggestionIndex ? "cyan" : "gray"}>
              {index === suggestionIndex ? "  > " : "    "}
              <Text bold>/{index + 1}</Text>
              {` ${suggestion}`}
            </Text>
          ))}
        </Box>
      )}

      <Box flexDirection="column" marginBottom={1}>
        {visibleMessages.map((message) => (
          <Box key={message.id} flexDirection="column" marginBottom={1}>
            <Text>
              <Text color={roleColor(message.role)} bold>
                {`${rolePrefix(message.role)}${roleLabel(message.role)}: `}
              </Text>
              {message.role === "bot" ? (
                <Text color={decisionColor(message.text)}>{message.text}</Text>
              ) : (
                <Text color={message.role === "system" ? "gray" : "white"}>{message.text}</Text>
              )}
            </Text>
            {message.pending && !message.text && <Text dimColor>{`  ... waiting for the first streaming chunk${dots}`}</Text>}
            {message.streaming && message.text && <Text color="yellow">{`  [receiving streaming chunks${dots}]`}</Text>}
          </Box>
        ))}
      </Box>

      <Text dimColor>{thinDivider}</Text>
      <Box marginTop={1} paddingX={1}>
        <Text color="green" bold>{"> "}</Text>
        {busy ? (
          <Text dimColor>
            {status === "Sending email"
              ? "Sending email... (Ctrl+C exits)"
              : `Response streaming${dots} (Esc cancels, Ctrl+C exits)`}
          </Text>
        ) : (
          <TextInput
            value={input}
            onChange={setInput}
            onSubmit={(value) => {
              void submit(value);
            }}
            placeholder={inputPlaceholder}
          />
        )}
      </Box>
    </Box>
  );
}
