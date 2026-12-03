const OpenAI = require("openai");

/**
 * AI provider layer for the bot engine: Grok (xAI) or OpenAI, chosen by an
 * admin toggle.
 *
 * xAI's Chat Completions API is OpenAI-compatible, so both providers go
 * through the same SDK with a different `baseURL` rather than a hand-rolled
 * fetch for Grok. That keeps retry/timeout handling identical on both paths
 * and means the three call sites in botEngine.js don't care which is active.
 *
 * Safety properties this module guarantees to its callers:
 *  - `chatCompletion()` NEVER throws. It returns `{ ok, text, provider }`,
 *    so a missing key, a rate limit, a timeout or a malformed response all
 *    degrade to the caller's own hand-written fallback instead of killing a
 *    cron tick.
 *  - A provider with no key configured is skipped, and if the OTHER one has
 *    a key the call falls over to it. With neither key set, every call
 *    returns `ok: false` immediately and the engine runs entirely on its
 *    canned content — a fully supported state, not an error.
 *  - Rate limiting is per-provider and per-process, so switching providers
 *    doesn't hand out a fresh budget for the one that was just throttled.
 */

const PROVIDERS = ["grok", "openai"];

const PROVIDER_CONFIG = {
  grok: {
    label: "Grok",
    envKey: "GROK_API_KEY",
    baseURL: process.env.GROK_BASE_URL || "https://api.x.ai/v1",
    // Overridable without a deploy; grok-3-mini is the cheap, fast tier
    // that suits short social posts.
    model: process.env.GROK_MODEL || "grok-3-mini",
  },
  openai: {
    label: "OpenAI",
    envKey: "OPENAI_API_KEY",
    baseURL: undefined, // SDK default
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
  },
};

const REQUEST_TIMEOUT_MS = 20000;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MAX_CALLS_PER_WINDOW = 30;

// Per-provider call timestamps, so throttling one doesn't throttle the other.
const callTimes = { grok: [], openai: [] };
const clients = {};

function apiKeyFor(provider) {
  const cfg = PROVIDER_CONFIG[provider];
  if (!cfg) return null;
  const key = process.env[cfg.envKey];
  return key && String(key).trim() ? String(key).trim() : null;
}

/** Which providers actually have a key configured right now. */
function availableProviders() {
  return PROVIDERS.filter((p) => Boolean(apiKeyFor(p)));
}

function isConfigured(provider) {
  return Boolean(apiKeyFor(provider));
}

function getClient(provider) {
  const key = apiKeyFor(provider);
  if (!key) return null;
  if (!clients[provider]) {
    const cfg = PROVIDER_CONFIG[provider];
    clients[provider] = new OpenAI({
      apiKey: key,
      ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
    });
  }
  return clients[provider];
}

function budgetAvailable(provider) {
  const now = Date.now();
  callTimes[provider] = (callTimes[provider] || []).filter(
    (t) => now - t < RATE_WINDOW_MS
  );
  return callTimes[provider].length < MAX_CALLS_PER_WINDOW;
}

/**
 * Resolves the provider to actually use for a call.
 *
 * The admin's choice wins whenever that provider has a key. If it doesn't,
 * we fall over to whichever one does rather than silently producing canned
 * content — an admin who set only OPENAI_API_KEY but left the default
 * "grok" selected should still get generated posts.
 */
function resolveProvider(preferred) {
  const want = PROVIDERS.includes(preferred) ? preferred : "grok";
  if (isConfigured(want) && budgetAvailable(want)) return want;

  const other = PROVIDERS.find((p) => p !== want);
  if (isConfigured(other) && budgetAvailable(other)) return other;

  // Preferred is configured but throttled — report it so the caller logs
  // the right reason, and the call will be refused below.
  if (isConfigured(want)) return want;
  if (isConfigured(other)) return other;
  return null;
}

/**
 * One chat completion. Returns `{ ok, text, provider, reason }` and never
 * throws.
 *
 * `preferred` is the admin's chosen provider; the resolved one is reported
 * back so stats and logs record what actually answered rather than what was
 * requested.
 */
async function chatCompletion({
  preferred,
  system,
  user,
  temperature = 0.9,
  maxTokens = 160,
}) {
  const provider = resolveProvider(preferred);
  if (!provider) {
    return { ok: false, text: "", provider: null, reason: "no_api_key" };
  }
  if (!budgetAvailable(provider)) {
    return { ok: false, text: "", provider, reason: "rate_limited" };
  }

  const client = getClient(provider);
  if (!client) {
    return { ok: false, text: "", provider, reason: "no_api_key" };
  }

  const { model, label } = PROVIDER_CONFIG[provider];

  try {
    callTimes[provider].push(Date.now());
    const completion = await client.chat.completions.create(
      {
        model,
        temperature,
        max_tokens: maxTokens,
        messages: [
          ...(system ? [{ role: "system", content: system }] : []),
          { role: "user", content: user },
        ],
      },
      { timeout: REQUEST_TIMEOUT_MS }
    );

    const text = completion?.choices?.[0]?.message?.content || "";
    if (!text.trim()) {
      return { ok: false, text: "", provider, reason: "empty_response" };
    }
    return { ok: true, text, provider, label };
  } catch (err) {
    // Auth failures, rate limits, timeouts and network errors all land here
    // and are reported the same way: the caller uses its fallback.
    console.error(
      `[aiProvider] ${label} completion failed:`,
      err?.message || err
    );
    return {
      ok: false,
      text: "",
      provider,
      reason: err?.status === 401 ? "bad_api_key" : "request_failed",
    };
  }
}

/** Shape used by the admin settings screen. */
function providerStatus(preferred) {
  return {
    active: resolveProvider(preferred),
    preferred: PROVIDERS.includes(preferred) ? preferred : "grok",
    grokConfigured: isConfigured("grok"),
    openaiConfigured: isConfigured("openai"),
    grokModel: PROVIDER_CONFIG.grok.model,
    openaiModel: PROVIDER_CONFIG.openai.model,
    anyConfigured: availableProviders().length > 0,
  };
}

module.exports = {
  PROVIDERS,
  PROVIDER_CONFIG,
  chatCompletion,
  resolveProvider,
  availableProviders,
  isConfigured,
  budgetAvailable,
  providerStatus,
};
