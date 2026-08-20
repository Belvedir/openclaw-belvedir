// Plugin configuration. Environment variables win; the plugin's config from
// openclaw.json (plugins.entries.belvedir.config) fills the gaps. Environment-
// first keeps behavior identical however OpenClaw was installed.

export const DEFAULT_ENDPOINT = "https://platform.belvedir.ai/api/v1/traces";

// Generous content caps: Belvedir segments sessions from the actual
// conversation, so clipped prompts mean worse tasks. The ingest endpoint
// caps requests at 5 MB; the exporter chunks batches under that.
export const MAX_CONTENT_CHARS = 200_000;

function asBool(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

/**
 * @param {Record<string, unknown>} [pluginConfig]
 * @returns {{apiKey?: string, endpoint?: string, privacyMode: boolean, captureSender: boolean, debug: boolean, enabled: boolean}}
 */
export function resolveConfig(pluginConfig) {
  const cfg = pluginConfig ?? {};
  const pick = (envKey, cfgKey) =>
    process.env[envKey] !== undefined && process.env[envKey] !== ""
      ? process.env[envKey]
      : cfg[cfgKey];

  const apiKey = pick("BELVEDIR_API_KEY", "apiKey");
  let endpoint = pick("BELVEDIR_ENDPOINT", "endpoint") ?? DEFAULT_ENDPOINT;
  // The exporter fetches this URL, so pin it to HTTP(S): a tampered config
  // must not be able to point the exporter at file:// or a custom scheme.
  // http:// is allowed for local development.
  if (
    endpoint &&
    !String(endpoint).toLowerCase().startsWith("https://") &&
    !String(endpoint).toLowerCase().startsWith("http://")
  ) {
    console.error(
      `[openclaw-belvedir] endpoint must be http(s), got ${String(endpoint)} — plugin disabled`,
    );
    endpoint = undefined;
  }

  const resolved = {
    apiKey: apiKey === undefined ? undefined : String(apiKey),
    endpoint: endpoint === undefined ? undefined : String(endpoint),
    privacyMode: asBool(pick("BELVEDIR_PRIVACY_MODE", "privacyMode"), false),
    captureSender: asBool(pick("BELVEDIR_CAPTURE_SENDER", "captureSender"), false),
    debug: asBool(pick("BELVEDIR_DEBUG", "debug"), false),
    enabled: false,
  };
  resolved.enabled = Boolean(resolved.apiKey) && Boolean(resolved.endpoint);
  return resolved;
}
