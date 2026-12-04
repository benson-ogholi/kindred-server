const mongoose = require("mongoose");

/**
 * A single document (singleton) holding the bot engine's switch and schedule.
 *
 * `botsDisabledAt` is the clock for the 30-day purge: it is set the moment
 * the engine is turned off and cleared the moment it is turned back on, so
 * the purge job only has to compare one timestamp. `lastActiveAt` records the
 * last time the engine actually produced something, which is what tells us
 * whether a long-disabled engine was ever in use.
 */
const FREQUENCY_MODES = ["x1", "x5", "x10", "x100"];

/**
 * Target bot ACTIONS PER HOUR for each mode.
 *
 *   x1   →   1 action  per hour  (one every 60 minutes)
 *   x5   →   5 actions per hour  (one every 12 minutes)
 *   x10  →  10 actions per hour  (one every  6 minutes)
 *   x100 → 100 actions per hour  (~1.67 per minute)
 *
 * An "action" is one unit of bot activity: a post, a news item, a poll, a
 * comment, a reaction, a vote or a reshare — not a full sweep of the roster.
 *
 * The scheduler ticks once a minute and spends CREDITS rather than firing a
 * whole hour's worth at the top of the hour: each tick adds
 * `perHour / 60` credits and performs however many whole actions have
 * accrued. That is what makes x100 arrive smoothly across the hour instead
 * of slamming OpenAI and Mongo in one second.
 */
const ACTIONS_PER_HOUR = { x1: 1, x5: 5, x10: 10, x100: 100 };

/**
 * Hard ceiling on actions in any single tick. x100 needs ~1.67/minute, so 4
 * leaves room for normal rounding while making a catch-up burst impossible
 * after the process has been down.
 */
const MAX_ACTIONS_PER_TICK = 4;

/** Credits never bank beyond this, for the same reason. */
const MAX_BANKED_CREDITS = 5;

const BotSettingsSchema = new mongoose.Schema(
  {
    // Enforces the singleton: only one document can ever hold this key.
    key: {
      type: String,
      default: "global",
      unique: true,
      immutable: true,
    },
    useBots: {
      type: Boolean,
      default: false,
    },
    /**
     * Master switch for voice/video calling. Lives here because this is
     * already the app-wide settings singleton with an admin surface and a
     * server-enforced gate — a second model would duplicate both.
     *
     * When false: no call may be started, answered or signalled. Chat,
     * feed and everything else are untouched.
     */
    callsEnabled: {
      type: Boolean,
      default: true,
    },
    callsDisabledMessage: {
      type: String,
      default: "Calling is temporarily unavailable. Please try again later.",
    },
    /**
     * App-wide feature toggles, keyed by the registry in
     * utils/kokohor/featureFlags.js. Mixed rather than a fixed shape so a
     * new flag needs no migration — an absent key reads as enabled.
     */
    features: {
      type: mongoose.Schema.Types.Mixed,
      default: () => ({}),
    },
    featuresToggledBy: { type: String, default: null },
    featuresToggledAt: { type: Date, default: null },

    callsToggledBy: { type: String, default: null },
    callsToggledAt: { type: Date, default: null },
    /**
     * Which AI writes the bots' content. Defaults to Grok; if the chosen
     * provider has no API key configured, utils/kokohor/aiProvider.js falls
     * over to the other one rather than dropping to canned text.
     */
    botProvider: {
      type: String,
      enum: ["grok", "openai"],
      default: "grok",
    },
    frequencyMode: {
      type: String,
      enum: FREQUENCY_MODES,
      default: "x10",
    },
    /**
     * Fractional carry between ticks, so a rate that isn't a whole number of
     * actions per minute still averages out correctly over the hour.
     */
    actionCredits: {
      type: Number,
      default: 0,
      min: 0,
    },
    /** Posts generated per run, across the whole roster. */
    postsPerRun: {
      type: Number,
      default: 2,
      min: 1,
      max: 10,
    },
    /**
     * How far apart newly AUTHORED posts are spaced. Separate from the
     * comment/reaction floors because a post is the most visible thing a
     * bot does, and admins want direct control over how fast the feed
     * fills with new content.
     */
    postSpacing: {
      type: String,
      enum: ["x1_5", "x5_10", "x30_60"],
      default: "x1_5",
    },

    /** Comments left per run, across recent public posts. */
    commentsPerRun: {
      type: Number,
      default: 2,
      min: 0,
      max: 10,
    },
    /** Set when bots are switched off; null while they're on. */
    botsDisabledAt: {
      type: Date,
      default: null,
    },
    /** Last time the engine generated anything. */
    lastActiveAt: {
      type: Date,
      default: null,
    },
    lastRunAt: {
      type: Date,
      default: null,
    },
    lastPurgeAt: {
      type: Date,
      default: null,
    },
    /** Who last flipped the switch — for the audit trail. */
    lastToggledBy: {
      type: String,
      default: null,
    },
    seededAt: {
      type: Date,
      default: null,
    },
    stats: {
      postsCreated: { type: Number, default: 0 },
      commentsCreated: { type: Number, default: 0 },
      reactionsCreated: { type: Number, default: 0 },
      votesCast: { type: Number, default: 0 },
      resharesCreated: { type: Number, default: 0 },
      openaiCalls: { type: Number, default: 0 },
      openaiFailures: { type: Number, default: 0 },
      fallbacksUsed: { type: Number, default: 0 },
    },
  },
  { timestamps: true }
);

/** Always use this instead of findOne — it creates the singleton on first call. */
BotSettingsSchema.statics.getSettings = async function () {
  let doc = await this.findOne({ key: "global" });
  if (!doc) {
    // upsert rather than create, so two simultaneous callers can't both insert.
    doc = await this.findOneAndUpdate(
      { key: "global" },
      { $setOnInsert: { key: "global" } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
  }
  return doc;
};

// Matches the convention used by UnifiedContent: constants hang off the
// model as statics, so `Model.FREQUENCY_MODES` and destructuring both work.
/** Minutes between authored posts for each spacing preset. */
const POST_SPACING_PRESETS = {
  x1_5: { label: "1–5 minutes", minMs: 60 * 1000, maxMs: 5 * 60 * 1000 },
  x5_10: { label: "5–10 minutes", minMs: 5 * 60 * 1000, maxMs: 10 * 60 * 1000 },
  x30_60: { label: "30–60 minutes", minMs: 30 * 60 * 1000, maxMs: 60 * 60 * 1000 },
};

BotSettingsSchema.statics.POST_SPACING_PRESETS = POST_SPACING_PRESETS;
BotSettingsSchema.statics.FREQUENCY_MODES = FREQUENCY_MODES;
BotSettingsSchema.statics.ACTIONS_PER_HOUR = ACTIONS_PER_HOUR;
BotSettingsSchema.statics.MAX_ACTIONS_PER_TICK = MAX_ACTIONS_PER_TICK;
BotSettingsSchema.statics.MAX_BANKED_CREDITS = MAX_BANKED_CREDITS;

module.exports = mongoose.model("BotSettings", BotSettingsSchema);
