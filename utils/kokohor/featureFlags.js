const BotSettings = require("../../models/kokohor/BotSettings");

/**
 * App-wide feature toggles.
 *
 * One registry, one cache, one admin surface — rather than a bespoke
 * switch per feature. The calls kill-switch was the first of these and now
 * lives here as the `calls` flag (see callGate.js, which delegates).
 *
 * Design rules that keep a toggle from breaking unrelated screens:
 *
 *  - Every flag DEFAULTS TO ON. A flag that doesn't exist yet, a settings
 *    document written before the flag was added, or a failed database read
 *    all resolve to enabled. Turning a feature off is always a deliberate
 *    act; nothing goes dark by accident.
 *
 *  - Unknown keys are rejected on write, so a typo in the admin UI cannot
 *    silently create a flag that nothing reads.
 *
 *  - The gate is advisory in the UI and binding on the server. Hiding a
 *    button is a courtesy; the route guard is the actual enforcement.
 */

const FEATURES = {
  calls: {
    label: "Voice & video calls",
    description: "Starting, answering and signalling 1:1 and group calls.",
    disabledMessage: "Calling is temporarily unavailable. Please try again later.",
  },
  bots: {
    label: "Bot engine",
    description: "Generated posts, comments, reactions and trends.",
    disabledMessage: "This feature is temporarily unavailable.",
  },
  status: {
    label: "Status updates",
    description: "Posting and viewing disappearing status updates.",
    disabledMessage: "Status updates are temporarily unavailable.",
  },
  polls: {
    label: "Polls",
    description: "Creating and voting on polls.",
    disabledMessage: "Polls are temporarily unavailable.",
  },
  meetings: {
    label: "Meetings",
    description: "Scheduling meetings and sending reminders.",
    disabledMessage: "Meeting scheduling is temporarily unavailable.",
  },
  documents: {
    label: "Document sharing",
    description: "Attaching and downloading documents in chat.",
    disabledMessage: "Document sharing is temporarily unavailable.",
  },
  announcements: {
    label: "Announcements",
    description: "The app-wide announcement banner.",
    disabledMessage: "Announcements are temporarily unavailable.",
  },
  trends: {
    label: "Trends",
    description: "The trending topics board on Search.",
    disabledMessage: "Trends are temporarily unavailable.",
  },
};

const FEATURE_KEYS = Object.keys(FEATURES);

/**
 * Cached because flags are read on hot paths — every call signalling
 * message, every feed request. A database read per check would add real
 * latency; five seconds of staleness costs nothing, and an admin toggle
 * clears the cache immediately anyway.
 */
const CACHE_MS = 5000;
let cache = { flags: null, at: 0 };

function defaults() {
  return FEATURE_KEYS.reduce((acc, k) => ({ ...acc, [k]: true }), {});
}

/** Normalises whatever is stored into a complete, all-keys-present map. */
function normalize(stored) {
  const out = defaults();
  if (!stored) return out;
  // Mongoose Map or plain object, depending on how it was written.
  const entries =
    typeof stored.entries === "function"
      ? Array.from(stored.entries())
      : Object.entries(stored);
  for (const [k, v] of entries) {
    // Only keys we know about, and only an explicit false disables.
    if (FEATURE_KEYS.includes(k)) out[k] = v !== false;
  }
  return out;
}

async function getFlags() {
  const now = Date.now();
  if (cache.flags && now - cache.at < CACHE_MS) return cache.flags;
  try {
    const s = await BotSettings.getSettings();
    cache = { flags: normalize(s.features), at: now };
  } catch (err) {
    // Fail OPEN. Taking features down because a settings read failed would
    // be a worse outcome than briefly serving a stale "enabled".
    console.error("[featureFlags] read failed:", err.message);
    cache = { flags: cache.flags || defaults(), at: now };
  }
  return cache.flags;
}

async function isEnabled(key) {
  if (!FEATURE_KEYS.includes(key)) return true; // unknown → never blocks
  return (await getFlags())[key] !== false;
}

function invalidateCache() {
  cache.at = 0;
}

/**
 * Express guard. Returns 403 with a friendly, specific message so the app
 * can show something better than a generic error.
 */
function requireFeature(key) {
  return async (req, res, next) => {
    if (await isEnabled(key)) return next();
    const meta = FEATURES[key] || {};
    console.log(`🚫 [featureFlags] blocked ${req.method} ${req.originalUrl} — ${key} is off`);
    return res.status(403).json({
      success: false,
      featureDisabled: key,
      message: meta.disabledMessage || "This feature is temporarily unavailable.",
    });
  };
}

/** Socket guard, mirroring requireFeature for realtime paths. */
async function guardFeatureSocket(socket, key, ack) {
  if (await isEnabled(key)) return true;
  const meta = FEATURES[key] || {};
  const payload = {
    featureDisabled: key,
    message: meta.disabledMessage || "This feature is temporarily unavailable.",
  };
  if (typeof ack === "function") ack({ ok: false, ...payload });
  socket.emit("kokohor-feature-disabled", payload);
  return false;
}

/** The shape the admin screen renders. */
async function describeFlags() {
  const flags = await getFlags();
  return FEATURE_KEYS.map((key) => ({
    key,
    label: FEATURES[key].label,
    description: FEATURES[key].description,
    enabled: flags[key] !== false,
  }));
}

module.exports = {
  FEATURES,
  FEATURE_KEYS,
  getFlags,
  isEnabled,
  requireFeature,
  guardFeatureSocket,
  describeFlags,
  invalidateCache,
  normalize,
};
