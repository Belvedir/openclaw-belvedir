# Security

OpenClaw plugins run inside the Gateway process, and OpenClaw gates
conversation content behind an explicit per-plugin operator grant
(`hooks.allowConversationAccess`). This plugin is built to make the review
that grant deserves practical, and to give dependency scanners nothing to
flag.

## What this plugin is

- A few hundred lines of plain JavaScript (`index.js`, `src/config.js`,
  `src/exporter.js`, `src/telemetry.js`) plus tests. No build step: what you
  review is exactly what runs.
- **Zero dependencies.** No `node_modules`, no lockfile, nothing for `npm
  audit` or a supply-chain scanner to audit. The only import outside Node
  built-ins is OpenClaw's own plugin SDK entry helper.

## What it does, exhaustively

- Registers observation-only hooks (`llm_input`, `llm_output`,
  `model_call_started/ended`, `before/after_tool_call`, `agent_end`) via
  `api.on(...)`. None of them return decisions: the plugin can never block,
  rewrite, or approve anything.
- Reads configuration from `BELVEDIR_*` environment variables and the
  plugin's `config` object in `openclaw.json`.
- Builds OpenTelemetry OTLP-JSON span payloads in memory from hook payloads.
- POSTs them (gzip JSON over HTTPS) to the configured Belvedir ingest
  endpoint, authenticated by your project API key in the `x-api-key` header.
  The endpoint scheme is validated at load: anything that is not `http(s)://`
  disables the plugin.

## What it never does

- No `eval`, `exec`, child processes, or dynamic imports.
- No file reads or writes.
- No network calls other than to the single configured endpoint.
- No modification of prompts, responses, or tool behavior.
- Without `hooks.allowConversationAccess: true`, OpenClaw itself withholds
  conversation content from the plugin.

## Data captured

Full prompts, responses, tool arguments/results, and token usage by default
(Belvedir segments sessions from the conversation content). Set
`BELVEDIR_PRIVACY_MODE=true` to strip all content and send only models,
token usage, and span structure. Channel sender ids are NOT captured unless
`BELVEDIR_CAPTURE_SENDER=true`.

## Verify it yourself

```bash
node tests/test-offline.js   # self-contained test, no network beyond localhost
npm audit                    # nothing to audit: zero dependencies
```

CI runs the offline test on every push.

## Reporting

Report vulnerabilities privately via GitHub Security Advisories on this
repository, or founders@fractalresearch.ai.
