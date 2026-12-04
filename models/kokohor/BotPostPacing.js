const mongoose = require("mongoose");

/**
 * Per-post bot comment pacing, stored in the DATABASE rather than memory.
 *
 * Three reasons it can't be an in-process map like botPacing.js:
 *
 *  1. Render can run more than one instance (web + cron worker). Two
 *     processes with separate memory would each think a post was free.
 *  2. A restart would clear the gaps and let a burst through on a post
 *     that was just commented on.
 *  3. The expensive part of commenting — the AI call — happens BETWEEN
 *     reading a post and writing to it. Two ticks can both pass an
 *     in-memory check, spend 4 seconds composing, and both write. Only an
 *     atomic database claim closes that window.
 *
 * The claim is a single `findOneAndUpdate` whose filter includes the time
 * condition. MongoDB applies a document update atomically, so of two
 * concurrent claimants exactly one matches and the other gets null. That
 * is the whole race protection — no locks, no retries.
 */

const botPostPacingSchema = new mongoose.Schema(
  {
    post: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UnifiedContent",
      required: true,
      unique: true,
      index: true,
    },
    // When a bot comment was last COMMITTED to this post. Null means none
    // yet, which is why every query below has to handle null explicitly —
    // `{ $lte: cutoff }` does not match a missing or null field.
    lastCommentAt: { type: Date, default: null },
    // Bot comments this post has received, for diagnostics only. Never a
    // gate — the per-post ceiling lives in botEngine.
    commentCount: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Lets the sweeper below find and drop rows for posts nobody is touching.
botPostPacingSchema.index({ lastCommentAt: 1 });

const DUPLICATE_KEY = 11000;

/**
 * Minimum gap, in both senses the spec asks for:
 *   - after a post is CREATED before any bot may comment on it
 *   - between two consecutive bot comments on the SAME post
 */
const MIN_GAP_MS = 5 * 60 * 1000;

botPostPacingSchema.statics.MIN_GAP_MS = MIN_GAP_MS;

/**
 * Attempts to reserve the right to comment on `postId`.
 *
 * Returns `{ claimed: true, previousAt }` when the caller may proceed, or
 * `{ claimed: false, waitMs, reason }` when it may not. `previousAt` must
 * be handed back to `release()` if the comment does not end up being
 * written, or the post stays blocked for the full gap for nothing.
 *
 * Call this BEFORE composing the comment, not after. Claiming afterwards
 * leaves the race window open for the entire duration of the AI call.
 */
botPostPacingSchema.statics.tryClaim = async function tryClaim(
  postId,
  { gapMs = MIN_GAP_MS, now = new Date() } = {}
) {
  if (!postId) return { claimed: false, waitMs: 0, reason: "no post id" };

  const cutoff = new Date(now.getTime() - gapMs);

  // Make sure a row exists. Concurrent upserts race here; the unique index
  // means one wins and the rest throw E11000, which is success for our
  // purposes — the row we need is there either way.
  try {
    await this.updateOne(
      { post: postId },
      { $setOnInsert: { post: postId, lastCommentAt: null, commentCount: 0 } },
      { upsert: true }
    );
  } catch (err) {
    if (err?.code !== DUPLICATE_KEY) throw err;
  }

  // The atomic claim. Matching on the time condition AND setting the new
  // time in one operation is what makes this safe: a second caller
  // arriving mid-flight no longer matches the filter.
  const claimed = await this.findOneAndUpdate(
    {
      post: postId,
      $or: [{ lastCommentAt: null }, { lastCommentAt: { $lte: cutoff } }],
    },
    { $set: { lastCommentAt: now }, $inc: { commentCount: 1 } },
    { new: false } // we want the PREVIOUS value, to be able to release it
  );

  if (claimed) {
    return { claimed: true, previousAt: claimed.lastCommentAt || null };
  }

  // Not eligible. Work out how long the caller would have to wait, for an
  // honest log line and an accurate admin ETA.
  const row = await this.findOne({ post: postId }).select("lastCommentAt");
  const last = row?.lastCommentAt ? new Date(row.lastCommentAt).getTime() : 0;
  const waitMs = last ? Math.max(0, last + gapMs - now.getTime()) : 0;
  return {
    claimed: false,
    waitMs,
    reason: waitMs
      ? `last bot comment ${Math.round((now.getTime() - last) / 1000)}s ago`
      : "claimed by another worker",
  };
};

/**
 * Hands a claim back when the comment was NOT written — no eligible bot,
 * a duplicate line, or a failed write.
 *
 * Restores the previous timestamp rather than clearing the field, so a
 * released claim cannot shorten the gap left by a genuine earlier comment.
 * Guarded on `lastCommentAt` still being ours: if another worker has since
 * claimed and genuinely commented, we must not roll their gap back.
 */
botPostPacingSchema.statics.release = async function release(
  postId,
  claimedAt,
  previousAt = null
) {
  if (!postId || !claimedAt) return false;
  const res = await this.updateOne(
    { post: postId, lastCommentAt: claimedAt },
    { $set: { lastCommentAt: previousAt }, $inc: { commentCount: -1 } }
  );
  return (res.modifiedCount || 0) > 0;
};

/**
 * Whether a post is old enough for bots to comment on at all.
 *
 * This is the "bots must not post and comment at the same time" rule, and
 * it applies to every post including bot-authored ones: a bot's own post
 * cannot receive bot comments until the gap has passed.
 *
 * No race protection needed — `createdAt` never changes.
 */
botPostPacingSchema.statics.postAgeOk = function postAgeOk(
  createdAt,
  { gapMs = MIN_GAP_MS, now = Date.now() } = {}
) {
  if (!createdAt) return false; // unknown age: treat as too new, not as old
  return now - new Date(createdAt).getTime() >= gapMs;
};

/** Milliseconds until a post becomes old enough. 0 when already eligible. */
botPostPacingSchema.statics.msUntilPostEligible =
  function msUntilPostEligible(createdAt, { gapMs = MIN_GAP_MS, now = Date.now() } = {}) {
    if (!createdAt) return gapMs;
    return Math.max(0, new Date(createdAt).getTime() + gapMs - now);
  };

/**
 * Drops rows whose gap has long since expired, so this collection doesn't
 * grow once per post forever. Safe to run any time: a row only matters
 * inside its own gap window.
 */
botPostPacingSchema.statics.sweep = async function sweep({
  olderThanMs = 24 * 60 * 60 * 1000,
} = {}) {
  const cutoff = new Date(Date.now() - olderThanMs);
  const res = await this.deleteMany({ lastCommentAt: { $lt: cutoff } });
  return res.deletedCount || 0;
};

module.exports =
  mongoose.models.BotPostPacing ||
  mongoose.model("BotPostPacing", botPostPacingSchema);
