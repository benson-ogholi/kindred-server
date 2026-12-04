/**
 * Global pacing floor, per action type.
 *
 * Separate from the per-item limits in botEngine.js. Those stop one POST
 * filling up too fast; this stops the whole SYSTEM acting too fast — the
 * difference matters, because 100 comments spread over 100 different posts
 * still looks like a bot farm if they all land inside a minute.
 *
 * The interval is re-rolled after every action, so the gap between two
 * comments is never the same twice. A fixed cadence is as obvious as no
 * cadence at all.
 *
 * These are FLOORS. Nothing in the engine, the scheduler or an admin test
 * run may act faster. A longer gap is always fine.
 */

/**
 * The hard minimum gap, shared with the per-post pacing in
 * models/kokohor/BotPostPacing.js. Defined here as a plain number rather
 * than imported, so this module stays free of model dependencies and can
 * be unit-tested on its own.
 */
const MIN_GAP_MS = 5 * 60 * 1000;

const ACTION_PACING = {
  // 1–5 minutes between comments, anywhere in the system.
  comment: { minMs: 60 * 1000, maxMs: 5 * 60 * 1000 },
  // Reactions are cheap and low-signal, so they may come much faster:
  // 2 seconds to 2 minutes.
  react: { minMs: 2 * 1000, maxMs: 2 * 60 * 1000 },
  // A vote is a considered act, like a comment: 1–5 minutes.
  vote: { minMs: 60 * 1000, maxMs: 5 * 60 * 1000 },
  // Reshares are visible on the feed, so they get the comment cadence.
  reshare: { minMs: 60 * 1000, maxMs: 5 * 60 * 1000 },
  // Authored content is the most visible of all — leave it slowest.
  // Floor raised to 5 minutes: bot posts must never land closer together
  // than the same minimum gap that governs commenting.
  post: { minMs: MIN_GAP_MS, maxMs: 10 * 60 * 1000 },
  news: { minMs: MIN_GAP_MS, maxMs: 10 * 60 * 1000 },
  poll: { minMs: 3 * 60 * 1000, maxMs: 15 * 60 * 1000 },
  familyShare: { minMs: 2 * 60 * 1000, maxMs: 10 * 60 * 1000 },
};

/**
 * When each action type may next run. In memory rather than the database:
 * it is read before every action, and a process restart legitimately
 * clears it — nothing has been posted by the new process yet.
 */
const nextAllowedAt = Object.create(null);

/**
 * Admin-selected spacing for authored posts, applied on top of the
 * defaults below. Set from BotSettings on each scheduler tick so a change
 * takes effect without a restart.
 */
let postSpacingOverride = null;

function setPostSpacing(preset) {
  // preset: { minMs, maxMs } or null to fall back to the defaults.
  //
  // Clamped to MIN_GAP_MS. An admin preset may make posts SLOWER but never
  // faster than the floor, so the "1-5 minutes" preset now behaves as
  // 5-5 minutes at its fast end. Deliberate: the floor is a guarantee, and
  // a preset that could undercut it would make the guarantee a suggestion.
  if (!preset || !preset.minMs || !preset.maxMs) {
    postSpacingOverride = null;
    return;
  }
  const minMs = Math.max(MIN_GAP_MS, preset.minMs);
  postSpacingOverride = { minMs, maxMs: Math.max(minMs, preset.maxMs) };
}

/** What the floor actually is, for admin UI and tests. */
function minimumGapMs() {
  return MIN_GAP_MS;
}

const AUTHORED = new Set(["post", "news", "poll"]);

function pacingFor(action) {
  if (postSpacingOverride && AUTHORED.has(action)) return postSpacingOverride;
  return ACTION_PACING[action] || ACTION_PACING.comment;
}

/** Milliseconds until this action type is allowed; 0 when due now. */
function msUntilDue(action) {
  const at = nextAllowedAt[action];
  if (!at) return 0;
  return Math.max(0, at - Date.now());
}

function isDue(action) {
  return msUntilDue(action) === 0;
}

/**
 * Records that an action just happened and rolls the next interval.
 * Called only after a SUCCESSFUL action — a skip shouldn't start a
 * cooldown, or a run with nothing to act on would throttle itself.
 */
function markPerformed(action) {
  const { minMs, maxMs } = pacingFor(action);
  const wait = minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
  nextAllowedAt[action] = Date.now() + wait;
  return wait;
}

/** The action types that are due right now, from a candidate list. */
function dueActions(actions) {
  return actions.filter(isDue);
}

/** Soonest-due action and how long until it is ready. */
function soonestDue(actions) {
  if (!actions.length) return { action: null, waitMs: 0 };
  let best = actions[0];
  let bestWait = msUntilDue(best);
  for (const a of actions) {
    const w = msUntilDue(a);
    if (w < bestWait) {
      best = a;
      bestWait = w;
    }
  }
  return { action: best, waitMs: bestWait };
}

/** Average seconds between actions of a type — used for ETAs. */
function averageIntervalMs(action) {
  const { minMs, maxMs } = pacingFor(action);
  return (minMs + maxMs) / 2;
}

/** Human-readable estimate for N actions of one type. */
function estimateDuration(action, count) {
  const ms = averageIntervalMs(action) * Math.max(0, count - 1);
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `about ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = (minutes / 60).toFixed(1).replace(/\.0$/, "");
  return `about ${hours} hour${hours === "1" ? "" : "s"}`;
}

/** Testing / admin visibility. */
function snapshot() {
  const out = {};
  for (const action of Object.keys(ACTION_PACING)) {
    out[action] = {
      minSeconds: ACTION_PACING[action].minMs / 1000,
      maxSeconds: ACTION_PACING[action].maxMs / 1000,
      dueInSeconds: Math.round(msUntilDue(action) / 1000),
    };
  }
  return out;
}

/** Clears every cooldown. Only for tests. */
function resetPacing() {
  for (const k of Object.keys(nextAllowedAt)) delete nextAllowedAt[k];
}

module.exports = {
  ACTION_PACING,
  MIN_GAP_MS,
  minimumGapMs,
  setPostSpacing,
  pacingFor,
  msUntilDue,
  isDue,
  markPerformed,
  dueActions,
  soonestDue,
  averageIntervalMs,
  estimateDuration,
  snapshot,
  resetPacing,
};
