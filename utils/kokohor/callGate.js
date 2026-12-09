const BotSettings = require("../../models/kokohor/BotSettings");
const featureFlags = require("./featureFlags");

/**
 * Server-side enforcement of the calls kill-switch.
 *
 * The app hides its call buttons when calling is off, but that is
 * convenience only — this is the check that counts. A client running an
 * older bundle, or one that simply ignores the flag, still cannot start,
 * answer or signal a call.
 *
 * The value is cached for a few seconds because the gate is consulted on
 * every signalling message (offer, answer, and every ICE candidate — which
 * can be dozens per call). A database read per candidate would add real
 * latency to the one path that is most sensitive to it.
 */

const CACHE_MS = 5000;
let cached = { callsEnabled: true, message: null, at: 0 };

let refreshing = null;

/**
 * Answers from the last known value at once and refreshes it in the
 * background when it is older than CACHE_MS. Signalling messages (offer,
 * answer) used to wait for two database reads whenever the cache had
 * expired, which added that round trip to the call's connect time. Only
 * the very first read after a restart waits.
 */
async function getCallSettings() {
  const now = Date.now();
  if (now - cached.at < CACHE_MS) return cached;
  if (!refreshing) {
    refreshing = loadCallSettings().finally(() => {
      refreshing = null;
    });
  }
  if (cached.at > 0) return cached;
  return refreshing;
}

async function loadCallSettings() {
  const now = Date.now();
  try {
    const s = await BotSettings.getSettings();
    // Calls are gated by BOTH the dedicated switch and the `calls` feature
    // flag — either can turn them off, and the flag registry is the
    // general mechanism the dedicated switch predates.
    const flagOn = await featureFlags.isEnabled("calls");
    cached = {
      callsEnabled: s.callsEnabled !== false && flagOn,
      message:
        s.callsDisabledMessage ||
        "Calling is temporarily unavailable. Please try again later.",
      at: now,
    };
  } catch (err) {
    // Fail OPEN. A settings read failure must not take calling down —
    // losing calls because the database hiccuped would be a worse outcome
    // than briefly honouring a stale "enabled".
    console.error("[callGate] settings read failed:", err.message);
    cached = { ...cached, at: now };
  }
  return cached;
}

/** True when calling is currently allowed. */
async function callsEnabled() {
  return (await getCallSettings()).callsEnabled;
}

/**
 * Guard for a socket call event. Emits a friendly notice to the caller and
 * returns false when calling is off.
 */
async function guardCallSocket(socket, roomId, label = "call") {
  const { callsEnabled: ok, message } = await getCallSettings();
  if (ok) return true;
  console.log(`🚫 [callGate] blocked ${label} from ${socket.id} — calls disabled`);
  socket.emit("kokohor-calls-disabled", { message });
  if (roomId) socket.emit("call-ended", { roomId, reason: "callsDisabled" });
  return false;
}

/** Clears the cache so an admin toggle takes effect immediately. */
function invalidateCallSettingsCache() {
  cached.at = 0;
  featureFlags.invalidateCache();
}

module.exports = {
  getCallSettings,
  callsEnabled,
  guardCallSocket,
  invalidateCallSettingsCache,
};
