// Belvedir plugin entrypoint: registers observation hooks that turn OpenClaw
// lifecycle events into Belvedir traces. Zero runtime dependencies.
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig } from "./src/config.js";
import { BelvedirTelemetry } from "./src/telemetry.js";

export default definePluginEntry({
  id: "belvedir",
  name: "Belvedir",
  description: "Send OpenClaw traces and conversations to Belvedir",
  register(api) {
    const config = resolveConfig(api.pluginConfig);
    const log = (msg) => api.logger.info(`belvedir: ${msg}`);
    if (!config.enabled) {
      api.logger.warn(
        "belvedir: no API key configured (BELVEDIR_API_KEY or plugins.entries.belvedir.config.apiKey) — plugin idle",
      );
      return;
    }
    const telemetry = new BelvedirTelemetry(config, log);
    const debug = config.debug ? log : () => {};

    api.on("llm_input", (event, ctx) => {
      debug(`llm_input run=${event?.runId}`);
      telemetry.onLlmInput(event, ctx);
    });
    api.on("llm_output", (event, ctx) => {
      debug(`llm_output run=${event?.runId}`);
      telemetry.onLlmOutput(event, ctx);
    });
    api.on("model_call_started", (event, ctx) => telemetry.onModelCallStarted(event, ctx));
    api.on("model_call_ended", (event, ctx) => telemetry.onModelCallEnded(event, ctx));
    api.on("before_tool_call", (event, ctx) => {
      telemetry.onBeforeToolCall(event, ctx);
      return undefined; // observation only — never blocks the tool
    });
    api.on("after_tool_call", (event, ctx) => telemetry.onAfterToolCall(event, ctx));
    api.on("agent_end", async (event, ctx) => {
      debug(`agent_end run=${event?.runId ?? ctx?.runId}`);
      await telemetry.onAgentEnd(event, ctx);
    });

    // Flush anything buffered when the gateway shuts down.
    api.registerService({
      id: "belvedir",
      start: () => {
        log(`connected to ${config.endpoint}${config.privacyMode ? " (privacy mode)" : ""}`);
      },
      stop: async () => {
        await telemetry.exporter.shutdown();
      },
    });
  },
});
