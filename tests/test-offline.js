// Offline self-test: run the simulator against a local capture server and
// assert the OTLP JSON payload has the shapes Belvedir's ingest expects.
// Standard library only — runs anywhere: node tests/test-offline.js

import assert from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

const testsDir = dirname(fileURLToPath(import.meta.url));
const captured = [];

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = Buffer.concat(chunks);
    if (req.headers["content-encoding"] === "gzip") {
      body = gunzipSync(body);
    }
    captured.push({ headers: req.headers, body: JSON.parse(body.toString("utf8")) });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"partialSuccess": {}}');
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

// Async spawn: a synchronous child wait would block this process's event
// loop and deadlock the capture server the child is posting to.
await promisify(execFile)(process.execPath, [join(testsDir, "simulate-run.js"), "offline-test"], {
  env: {
    ...process.env,
    BELVEDIR_API_KEY: "bv_live_test",
    BELVEDIR_ENDPOINT: `http://127.0.0.1:${port}/api/v1/traces`,
  },
  timeout: 60_000,
});

const spans = [];
for (const req of captured) {
  assert.equal(req.headers["x-api-key"], "bv_live_test");
  for (const rs of req.body.resourceSpans) {
    const res = Object.fromEntries(rs.resource.attributes.map((a) => [a.key, a.value.stringValue]));
    assert.equal(res["service.name"], "openclaw");
    for (const ss of rs.scopeSpans) {
      spans.push(...ss.spans);
    }
  }
}

const attrs = (s) =>
  Object.fromEntries(
    s.attributes.map((a) => [
      a.key,
      a.value.stringValue ?? a.value.intValue ?? a.value.boolValue ?? a.value.doubleValue,
    ]),
  );

// 2 turns: 2 agent roots + 2 chat + 3 api + 1 tool.
assert.equal(spans.length, 8, spans.map((s) => s.name).join(","));
for (const s of spans) {
  assert.match(s.traceId, /^[0-9a-f]{32}$/);
  assert.match(s.spanId, /^[0-9a-f]{16}$/);
  assert.match(s.startTimeUnixNano, /^\d+$/);
  assert.match(s.endTimeUnixNano, /^\d+$/);
  assert.equal(attrs(s)["session.id"], "offline-test");
}
assert.equal(new Set(spans.map((s) => s.traceId)).size, 2); // one trace per turn

const agents = spans.filter((s) => s.name === "agent");
const chats = spans.filter((s) => s.name.startsWith("chat "));
const apis = spans.filter((s) => s.name.startsWith("api "));
const tools = spans.filter((s) => s.name.startsWith("tool:"));
assert.deepEqual([agents.length, chats.length, apis.length, tools.length], [2, 2, 3, 1]);

const chatIds = new Set(chats.map((s) => s.spanId));
for (const s of [...apis, ...tools]) {
  assert.ok(s.parentSpanId && chatIds.has(s.parentSpanId), `${s.name} not under a chat span`);
}
for (const s of agents) {
  assert.ok(!s.parentSpanId, "agent root has a parent");
}

// Conversation content in the shapes Belvedir's assembler reads.
const chat1 = chats.find((s) => String(attrs(s)["gen_ai.input.messages"]).includes("capital of France"));
const inp = JSON.parse(String(attrs(chat1)["gen_ai.input.messages"]));
assert.equal(inp[0].role, "user");
const out = JSON.parse(String(attrs(chat1)["gen_ai.output.messages"]));
assert.equal(out[0].role, "assistant");
assert.ok(out[0].content.includes("Paris"));
assert.equal(attrs(chat1)["gen_ai.system_instructions"], "You are OpenClaw.");

// Turn-2 chat carries the growing history, with OpenClaw's toolCall blocks
// normalized to semconv tool_call parts and toolResult roles mapped to tool.
const chat2 = chats.find((s) => s !== chat1);
const hist2 = JSON.parse(String(attrs(chat2)["gen_ai.input.messages"]));
assert.equal(hist2.length, 5);
const tcMsg = hist2.find((m) => Array.isArray(m.parts));
assert.equal(tcMsg.parts[0].type, "tool_call");
assert.equal(tcMsg.parts[0].name, "calculator");
assert.ok(hist2.some((m) => m.role === "tool" && m.content === "408"));

// Usage rides on the chat spans.
const usageIn = chats.reduce((n, s) => n + Number(attrs(s)["gen_ai.usage.input_tokens"] ?? 0), 0);
const usageOut = chats.reduce((n, s) => n + Number(attrs(s)["gen_ai.usage.output_tokens"] ?? 0), 0);
assert.deepEqual([usageIn, usageOut], [560, 54]);
assert.ok(chats.some((s) => Number(attrs(s)["gen_ai.usage.cache_read.input_tokens"]) === 16));

// Tool span carries the Traceloop entity attrs the assembler mines.
const tool = attrs(tools[0]);
assert.equal(tool["traceloop.span.kind"], "tool");
assert.equal(tool["traceloop.entity.name"], "calculator");
assert.equal(tool["traceloop.entity.output"], "408");

// Sender capture is off by default.
for (const s of spans) {
  assert.ok(!("user.id" in attrs(s)));
}

server.close();
console.log("offline self-test: OK (8 spans, 2 traces, conversation + usage + tool intact)");
