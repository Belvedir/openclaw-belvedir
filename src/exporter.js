// OTLP-JSON span buffer and sender.
//
// Belvedir's ingest endpoint (/api/v1/traces) is a standard OTLP/HTTP trace
// receiver that accepts http/json, so spans are built as plain objects and
// sent with the built-in fetch — no OpenTelemetry SDK, no dependencies.
//
// Spans buffer in memory and flush when a turn ends, when the buffer grows
// large, and on gateway shutdown. Failures are logged and dropped after one
// retry: telemetry must never take the agent down.

import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";

export const PLUGIN_VERSION = "0.1.0";

// Ingest-side limits: 5 MB per request, 1000 spans. Stay comfortably under.
const MAX_BATCH_SPANS = 500;
const MAX_BATCH_BYTES = 3_500_000;
const FLUSH_AT_BUFFER = 200;
const REQUEST_TIMEOUT_MS = 15_000;

export const nowNs = () => (BigInt(Date.now()) * 1_000_000n).toString();
export const newTraceId = () => randomBytes(16).toString("hex");
export const newSpanId = () => randomBytes(8).toString("hex");

function attrValue(value) {
  if (typeof value === "boolean") {
    return { boolValue: value };
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "string") {
    return { stringValue: value };
  }
  return { stringValue: JSON.stringify(value) };
}

export function encodeAttributes(attrs) {
  return Object.entries(attrs)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([key, v]) => ({ key, value: attrValue(v) }));
}

export function makeSpan(params) {
  const span = {
    traceId: params.traceId,
    spanId: params.spanId,
    name: params.name,
    kind: 1, // INTERNAL
    startTimeUnixNano: params.startNs,
    endTimeUnixNano: params.endNs,
    attributes: encodeAttributes(params.attributes),
    status: { code: params.error ? 2 : 1 },
  };
  if (params.parentSpanId) {
    span.parentSpanId = params.parentSpanId;
  }
  if (params.error && params.statusMessage) {
    span.status.message = String(params.statusMessage).slice(0, 500);
  }
  return span;
}

export class Exporter {
  /**
   * @param {{apiKey?: string, endpoint?: string, debug: boolean}} config
   * @param {(msg: string) => void} log
   */
  constructor(config, log) {
    this.config = config;
    this.log = log;
    this.buffer = [];
    this.inFlight = new Set();
    this.authFailed = false;
  }

  add(span) {
    this.buffer.push(span);
    if (this.buffer.length >= FLUSH_AT_BUFFER) {
      void this.flush();
    }
  }

  /** Drain the buffer and send. Resolves when every batch has settled. */
  async flush() {
    const spans = this.buffer;
    this.buffer = [];
    if (spans.length === 0 || this.authFailed) {
      return;
    }
    for (const batch of this.batches(spans)) {
      const send = this.send(batch);
      this.inFlight.add(send);
      try {
        await send;
      } finally {
        this.inFlight.delete(send);
      }
    }
  }

  /** Flush and wait for anything still in flight (gateway shutdown). */
  async shutdown() {
    await this.flush();
    await Promise.allSettled([...this.inFlight]);
  }

  *batches(spans) {
    let batch = [];
    let size = 0;
    for (const span of spans) {
      const spanSize = JSON.stringify(span).length;
      if (batch.length > 0 && (batch.length >= MAX_BATCH_SPANS || size + spanSize > MAX_BATCH_BYTES)) {
        yield batch;
        batch = [];
        size = 0;
      }
      batch.push(span);
      size += spanSize;
    }
    if (batch.length > 0) {
      yield batch;
    }
  }

  async send(spans) {
    const body = gzipSync(
      JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: encodeAttributes({
                "service.name": "openclaw",
                "telemetry.sdk.name": "openclaw-belvedir",
                "telemetry.sdk.version": PLUGIN_VERSION,
              }),
            },
            scopeSpans: [
              {
                scope: { name: "openclaw-belvedir", version: PLUGIN_VERSION },
                spans,
              },
            ],
          },
        ],
      }),
    );
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await fetch(this.config.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
            "x-api-key": this.config.apiKey,
          },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.ok) {
          if (this.config.debug) {
            this.log(`exported ${spans.length} spans`);
          }
          return;
        }
        const detail = (await response.text().catch(() => "")).slice(0, 200);
        if (response.status === 401 || response.status === 402) {
          // Bad key or paused billing: retrying every turn just spams.
          this.authFailed = true;
          this.log(`export disabled (${response.status}): ${detail}`);
          return;
        }
        if (attempt === 2) {
          this.log(`dropped ${spans.length} spans (${response.status}): ${detail}`);
          return;
        }
      } catch (error) {
        if (attempt === 2) {
          this.log(`dropped ${spans.length} spans: ${String(error)}`);
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}
