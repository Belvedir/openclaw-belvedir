// Drive the plugin's hook handlers exactly the way OpenClaw fires them.
//
// Simulates a two-turn session with a tool call and real-looking payloads,
// then flushes. Point it at any Belvedir project:
//
//     BELVEDIR_API_KEY=bv_live_... \
//     BELVEDIR_ENDPOINT=http://localhost:3000/api/v1/traces \
//     node tests/simulate-run.js [session-id]
//
// Prints the session id it used; the traces then appear on the project's
// Data pages (and segment into tasks once the clustering worker runs).

import { randomBytes } from "node:crypto";
import { resolveConfig } from "../src/config.js";
import { BelvedirTelemetry } from "../src/telemetry.js";

const sessionId = process.argv[2] ?? `openclaw-sim-${randomBytes(6).toString("hex")}`;
const config = resolveConfig();
if (!config.enabled) {
  console.error("BELVEDIR_API_KEY is not set — nothing to do");
  process.exit(1);
}
const telemetry = new BelvedirTelemetry(config, (msg) => console.error(`[openclaw-belvedir] ${msg}`));

const model = "anthropic/claude-fable-5";
const provider = "anthropic";
const ctx = { sessionId, sessionKey: "discord:group:demo", channel: "discord", senderId: "user-42" };

// ---- turn 1: question answered with a tool call
const run1 = "run-1";
const history1 = [{ role: "user", content: "What is the capital of France? Then compute 12 * 34." }];
telemetry.onLlmInput(
  {
    runId: run1,
    sessionId,
    provider,
    model,
    systemPrompt: "You are OpenClaw.",
    prompt: history1[0].content,
    historyMessages: [],
  },
  ctx,
);
telemetry.onModelCallStarted({ runId: run1, callId: "call-1", sessionId, provider, model, api: "chat", transport: "http" }, ctx);
telemetry.onModelCallEnded({ runId: run1, callId: "call-1", sessionId, provider, model, durationMs: 800, outcome: "completed" }, ctx);
telemetry.onBeforeToolCall({ toolName: "calculator", params: { expr: "12*34" }, runId: run1, toolCallId: "tc-1" }, { ...ctx, runId: run1 });
telemetry.onAfterToolCall(
  { toolName: "calculator", params: { expr: "12*34" }, runId: run1, toolCallId: "tc-1", result: "408", durationMs: 20 },
  { ...ctx, runId: run1 },
);
telemetry.onModelCallStarted({ runId: run1, callId: "call-2", sessionId, provider, model, api: "chat", transport: "http" }, ctx);
telemetry.onModelCallEnded({ runId: run1, callId: "call-2", sessionId, provider, model, durationMs: 600, outcome: "completed" }, ctx);
const answer1 = "The capital of France is Paris, and 12 * 34 = 408.";
telemetry.onLlmOutput(
  {
    runId: run1,
    sessionId,
    provider,
    model,
    prompt: history1[0].content,
    assistantTexts: [answer1],
    usage: { input: 320, output: 42, cacheRead: 16 },
    resolvedRef: model,
  },
  ctx,
);
await telemetry.onAgentEnd({ runId: run1, messages: [], success: true, durationMs: 1500 }, ctx);

// ---- turn 2: follow-up in the same session
const run2 = "run-2";
const history2 = [
  ...history1,
  // Real OpenClaw history shapes: tool-call content blocks and toolResult roles.
  { role: "assistant", content: [{ type: "toolCall", name: "calculator", arguments: { expr: "12*34" } }] },
  { role: "toolResult", content: [{ type: "text", text: "408" }] },
  { role: "assistant", content: answer1 },
];
telemetry.onLlmInput(
  {
    runId: run2,
    sessionId,
    provider,
    model,
    systemPrompt: "You are OpenClaw.",
    prompt: "Thanks! Now what is 408 squared?",
    historyMessages: history2,
  },
  ctx,
);
telemetry.onModelCallStarted({ runId: run2, callId: "call-3", sessionId, provider, model, api: "chat", transport: "http" }, ctx);
telemetry.onModelCallEnded({ runId: run2, callId: "call-3", sessionId, provider, model, durationMs: 500, outcome: "completed" }, ctx);
telemetry.onLlmOutput(
  {
    runId: run2,
    sessionId,
    provider,
    model,
    assistantTexts: ["408 squared is 166,464."],
    usage: { input: 240, output: 12 },
    resolvedRef: model,
  },
  ctx,
);
await telemetry.onAgentEnd({ runId: run2, messages: [], success: true, durationMs: 900 }, ctx);

await telemetry.exporter.shutdown();
console.log(sessionId);
