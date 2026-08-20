// Hook handlers: OpenClaw lifecycle events -> Belvedir spans.
//
// One agent run (turn) becomes one trace:
//
//     agent (root, closed by agent_end)
//       chat <model>          (llm_input/llm_output — carries the conversation)
//         api <model>         (model_call_started/ended — per-request timing)
//         tool: <name>        (before/after_tool_call — arguments and result)
//
// Every span carries `session.id` from OpenClaw's real session identity, so
// multi-turn OpenClaw sessions become Belvedir sessions (the stock OTel
// exporter deliberately omits session ids, forcing one-session-per-turn).
// Message attributes use the OTel GenAI names (`gen_ai.input.messages` /
// `gen_ai.output.messages`, plain {role, content} JSON) and tool results the
// Traceloop entity names — the two shapes Belvedir's assembler reads natively.

import { MAX_CONTENT_CHARS } from "./config.js";
import { Exporter, makeSpan, newSpanId, newTraceId, nowNs } from "./exporter.js";

// Keep at most this much serialized conversation on a single span. The
// newest messages win — that matches what the model actually saw last.
const MAX_MESSAGES_JSON_CHARS = 1_500_000;

function clip(text, limit = MAX_CONTENT_CHARS) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function contentText(content) {
  if (content === null || content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    // Content-block arrays ({type:"text", text|content}) flatten to text.
    const texts = content
      .map((block) => {
        if (block && typeof block === "object") {
          if (typeof block.text === "string") {
            return block.text;
          }
          if (typeof block.content === "string") {
            return block.content;
          }
        }
        return undefined;
      })
      .filter(Boolean);
    if (texts.length > 0) {
      return texts.join("\n");
    }
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

// OpenClaw history roles that mean "tool result" — the assembler's special
// role is "tool".
const TOOL_RESULT_ROLES = new Set(["toolresult", "tool_result", "tool"]);
const TOOL_CALL_TYPES = new Set(["toolcall", "tool_call", "tool_use"]);

function normalizeMessage(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    const content = clip(contentText(item));
    return content ? { role: "user", content } : undefined;
  }
  let role = typeof item.role === "string" && item.role ? item.role : "user";
  if (TOOL_RESULT_ROLES.has(role.toLowerCase())) {
    role = "tool";
  }
  const raw = item.content ?? item.text;
  const blocks = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : null;
  if (blocks) {
    // Tool-call blocks become semconv tool_call parts so the conversation
    // shows a tool call, not raw JSON pretending to be assistant prose.
    const texts = [];
    const toolCalls = [];
    for (const block of blocks) {
      const type = block && typeof block === "object" ? String(block.type ?? "").toLowerCase() : "";
      if (TOOL_CALL_TYPES.has(type)) {
        toolCalls.push({
          type: "tool_call",
          name: block.name ? String(block.name) : undefined,
          arguments: contentText(block.arguments ?? block.input ?? block.args),
        });
      } else {
        let text;
        if (typeof block === "string") {
          text = block;
        } else if (block && typeof block === "object" && typeof block.text === "string") {
          text = block.text;
        } else if (block && typeof block === "object" && typeof block.content === "string") {
          text = block.content;
        } else {
          text = contentText(block);
        }
        if (text) {
          texts.push(clip(text));
        }
      }
    }
    if (toolCalls.length > 0) {
      return {
        role,
        parts: [...texts.map((content) => ({ type: "text", content })), ...toolCalls],
      };
    }
    const content = clip(texts.join("\n"));
    return content ? { role, content } : undefined;
  }
  const content = clip(contentText(raw));
  return content ? { role, content } : undefined;
}

function normalizeMessages(history, pendingUserMessage) {
  const messages = [];
  if (Array.isArray(history)) {
    for (const item of history) {
      const msg = normalizeMessage(item);
      if (msg) {
        messages.push(msg);
      }
    }
  }
  if (pendingUserMessage) {
    const text = clip(contentText(pendingUserMessage));
    if (text && (messages.length === 0 || messages[messages.length - 1].content !== text)) {
      messages.push({ role: "user", content: text });
    }
  }
  return messages;
}

function messagesJson(messages) {
  if (messages.length === 0) {
    return undefined;
  }
  let current = [...messages];
  for (;;) {
    const serialized = JSON.stringify(current);
    if (serialized.length <= MAX_MESSAGES_JSON_CHARS || current.length <= 1) {
      return serialized;
    }
    const dropIndex = current.findIndex((m) => m.role !== "system");
    if (dropIndex === -1) {
      return serialized.slice(0, MAX_MESSAGES_JSON_CHARS);
    }
    current = [...current.slice(0, dropIndex), ...current.slice(dropIndex + 1)];
  }
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function openSpan(name, parentSpanId, attributes) {
  return { spanId: newSpanId(), startNs: nowNs(), name, parentSpanId, attributes };
}

export class BelvedirTelemetry {
  /**
   * @param {ReturnType<typeof import("./config.js").resolveConfig>} config
   * @param {(msg: string) => void} log
   */
  constructor(config, log) {
    this.config = config;
    this.exporter = new Exporter(config, log);
    /** @type {Map<string, object>} */
    this.turns = new Map();
  }

  sessionOf(evt, ctx) {
    const candidate = evt.sessionId ?? ctx?.sessionId ?? evt.sessionKey ?? ctx?.sessionKey;
    return candidate ? String(candidate).slice(0, 200) : undefined;
  }

  turnFor(runId, evt, ctx, model, provider, create = true) {
    const key = runId ? String(runId) : undefined;
    if (key) {
      let turn = this.turns.get(key);
      if (!turn && !create) {
        return undefined;
      }
      if (!turn) {
        turn = {
          traceId: newTraceId(),
          sessionId: this.sessionOf(evt, ctx),
          userId: undefined,
          root: openSpan("agent", undefined, {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.request.model": model ? String(model) : undefined,
            "gen_ai.provider.name": provider ? String(provider) : undefined,
            "openclaw.channel": ctx?.channel,
            "openclaw.run_id": key,
          }),
          chat: undefined,
          apis: new Map(),
          tools: new Map(),
        };
        this.turns.set(key, turn);
      }
      if (!turn.sessionId) {
        turn.sessionId = this.sessionOf(evt, ctx);
      }
      if (this.config.captureSender && !turn.userId && ctx?.senderId) {
        turn.userId = String(ctx.senderId).slice(0, 200);
      }
      return turn;
    }
    // Hooks that carry no runId fall back to the only open turn.
    return this.turns.size === 1 ? [...this.turns.values()][0] : undefined;
  }

  emit(turn, span, extra, error = false, message = undefined) {
    this.exporter.add(
      makeSpan({
        traceId: turn.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        name: span.name,
        startNs: span.startNs,
        endNs: nowNs(),
        attributes: {
          "session.id": turn.sessionId,
          ...(turn.userId ? { "user.id": turn.userId } : {}),
          ...span.attributes,
          ...extra,
        },
        error,
        statusMessage: message,
      }),
    );
  }

  // ------------------------------------------------------------- hooks

  onLlmInput(evt, ctx) {
    const turn = this.turnFor(evt.runId, evt, ctx, evt.model, evt.provider);
    if (!turn) {
      return;
    }
    // Retries/failover fire llm_input again before llm_output closed the
    // previous span; close it first so nothing is silently lost.
    if (turn.chat) {
      this.emit(turn, turn.chat, { "openclaw.span.unclosed": true });
      turn.chat = undefined;
    }
    const attrs = {
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": evt.model ? String(evt.model) : undefined,
      "gen_ai.provider.name": evt.provider ? String(evt.provider) : undefined,
    };
    if (!this.config.privacyMode) {
      attrs["gen_ai.input.messages"] = messagesJson(
        normalizeMessages(evt.historyMessages, evt.prompt),
      );
      if (typeof evt.systemPrompt === "string" && evt.systemPrompt) {
        attrs["gen_ai.system_instructions"] = clip(evt.systemPrompt);
      }
    }
    turn.chat = openSpan(`chat ${String(evt.model ?? "")}`.trim(), turn.root.spanId, attrs);
  }

  onLlmOutput(evt, ctx) {
    const turn = this.turnFor(evt.runId, evt, ctx, evt.model, evt.provider, false);
    if (!turn || !turn.chat) {
      return;
    }
    const extra = {
      "gen_ai.response.model": String(evt.resolvedRef ?? evt.model ?? ""),
    };
    const usage = evt.usage;
    if (usage) {
      extra["gen_ai.usage.input_tokens"] = toInt(usage.input);
      extra["gen_ai.usage.output_tokens"] = toInt(usage.output);
      if (toInt(usage.cacheRead)) {
        extra["gen_ai.usage.cache_read.input_tokens"] = toInt(usage.cacheRead);
      }
      if (toInt(usage.cacheWrite)) {
        extra["gen_ai.usage.cache_creation.input_tokens"] = toInt(usage.cacheWrite);
      }
    }
    if (!this.config.privacyMode) {
      const texts = Array.isArray(evt.assistantTexts)
        ? evt.assistantTexts.map((t) => contentText(t)).filter(Boolean)
        : [];
      if (texts.length > 0) {
        extra["gen_ai.output.messages"] = JSON.stringify([
          { role: "assistant", content: clip(texts.join("\n")) },
        ]);
      }
    }
    const span = turn.chat;
    turn.chat = undefined;
    this.emit(turn, span, extra);
  }

  onModelCallStarted(evt, ctx) {
    const turn = this.turnFor(evt.runId, evt, ctx, evt.model, evt.provider);
    if (!turn || !evt.callId) {
      return;
    }
    const parent = turn.chat ?? turn.root;
    turn.apis.set(
      String(evt.callId),
      openSpan(`api ${String(evt.model ?? "")}`.trim(), parent.spanId, {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": evt.model ? String(evt.model) : undefined,
        "gen_ai.provider.name": evt.provider ? String(evt.provider) : undefined,
        "openclaw.api": evt.api ? String(evt.api) : undefined,
        "openclaw.transport": evt.transport ? String(evt.transport) : undefined,
      }),
    );
  }

  onModelCallEnded(evt, ctx) {
    const turn = this.turnFor(evt.runId, evt, ctx, evt.model, evt.provider, false);
    if (!turn) {
      return;
    }
    const span = evt.callId ? turn.apis.get(String(evt.callId)) : undefined;
    if (!span) {
      return;
    }
    turn.apis.delete(String(evt.callId));
    const failed = evt.outcome === "error";
    this.emit(
      turn,
      span,
      {
        "gen_ai.response.model": evt.model ? String(evt.model) : undefined,
        ...(failed && evt.errorCategory ? { "error.type": String(evt.errorCategory) } : {}),
      },
      failed,
      failed ? String(evt.errorCategory ?? "model call failed") : undefined,
    );
  }

  onBeforeToolCall(evt, ctx) {
    const turn = this.turnFor(evt.runId ?? ctx?.runId, evt, ctx);
    if (!turn) {
      return;
    }
    const toolName = String(evt.toolName ?? "tool");
    const key = `${toolName}:${String(evt.toolCallId ?? ctx?.runId ?? "")}`;
    const attrs = {
      "traceloop.span.kind": "tool",
      "traceloop.entity.name": toolName,
      "gen_ai.tool.name": toolName,
      "gen_ai.tool.call.id": evt.toolCallId ? String(evt.toolCallId).slice(0, 200) : undefined,
    };
    if (!this.config.privacyMode && evt.params !== undefined) {
      attrs["traceloop.entity.input"] = clip(contentText(evt.params), 50_000);
    }
    const parent = turn.chat ?? turn.root;
    turn.tools.set(key, openSpan(`tool: ${toolName}`, parent.spanId, attrs));
  }

  onAfterToolCall(evt, ctx) {
    const turn = this.turnFor(evt.runId ?? ctx?.runId, evt, ctx, undefined, undefined, false);
    if (!turn) {
      return;
    }
    const toolName = String(evt.toolName ?? "tool");
    const key = `${toolName}:${String(evt.toolCallId ?? ctx?.runId ?? "")}`;
    const span = turn.tools.get(key);
    if (!span) {
      return;
    }
    turn.tools.delete(key);
    const extra = {};
    if (!this.config.privacyMode && evt.result !== undefined && evt.result !== null) {
      extra["traceloop.entity.output"] = clip(contentText(evt.result), 50_000);
    }
    const failed = Boolean(evt.error);
    this.emit(turn, span, extra, failed, failed ? String(evt.error) : undefined);
  }

  async onAgentEnd(evt, ctx) {
    // Observation hooks run fire-and-forget in parallel: llm_output for the
    // final attempt routinely lands a few ms AFTER agent_end. Give the
    // stragglers a moment before closing the turn (live-observed on
    // OpenClaw 2026.7.1: agent_end at +0ms, llm_output at +3ms).
    await new Promise((resolve) => setTimeout(resolve, 250));
    const key = evt.runId ?? ctx?.runId;
    const turn = key
      ? this.turns.get(String(key))
      : this.turns.size === 1
        ? [...this.turns.values()][0]
        : undefined;
    if (!turn) {
      return;
    }
    this.turns.delete(key ? String(key) : [...this.turns.keys()][0]);
    // Close anything the turn left open so no span is silently lost.
    if (turn.chat) {
      this.emit(turn, turn.chat, { "openclaw.span.unclosed": true });
    }
    for (const span of turn.apis.values()) {
      this.emit(turn, span, { "openclaw.span.unclosed": true });
    }
    for (const span of turn.tools.values()) {
      this.emit(turn, span, { "openclaw.span.unclosed": true });
    }
    const success = evt.success !== false;
    this.emit(
      turn,
      turn.root,
      {
        "openclaw.run.success": success,
        ...(evt.error ? { "error.type": clip(String(evt.error), 200) } : {}),
      },
      !success,
      evt.error ? String(evt.error) : undefined,
    );
    // A turn ended: ship it now so it's visible in Belvedir immediately.
    await this.exporter.flush();
  }
}
