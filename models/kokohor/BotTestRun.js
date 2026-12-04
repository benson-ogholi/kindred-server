const mongoose = require("mongoose");

/**
 * One admin test run of bot activity.
 *
 * The document IS the progress feed: the runner updates `completed`,
 * `succeeded`, `skipped` and `failed` after every single item, and the app
 * polls this record to render "47 out of 100". Keeping progress in the
 * database rather than in process memory means a poll from any device sees
 * the same state, and an interrupted run leaves a readable record of how
 * far it got instead of vanishing.
 *
 * `cancelRequested` is the stop button: the runner checks it between items,
 * so cancelling takes effect within one item rather than aborting
 * mid-write.
 */
const RUN_STATUSES = [
  "running",
  "completed",
  "cancelled",
  "failed",
  "interrupted",
];

const BotTestRunSchema = new mongoose.Schema(
  {
    total: { type: Number, required: true, min: 1 },
    /** Which activity types this run may perform. */
    types: [{ type: String }],

    completed: { type: Number, default: 0 },
    succeeded: { type: Number, default: 0 },
    /** Nothing eligible to act on — expected, not an error. */
    skipped: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },

    status: { type: String, enum: RUN_STATUSES, default: "running", index: true },
    cancelRequested: { type: Boolean, default: false },

    /** Human-readable line for the current item, e.g. "comment · food". */
    currentActivity: { type: String, default: null },
    /** Tail of recent items, newest last. Capped by the runner. */
    log: [
      {
        at: { type: Date, default: Date.now },
        index: Number,
        action: String,
        outcome: { type: String, enum: ["ok", "skip", "error"] },
        detail: String,
        _id: false,
      },
    ],

    /** Milliseconds between items — the pacing that stops a burst. */
    pacingMs: { type: Number, default: 400 },

    /**
     * Set when this run targets ONE post (an admin comment campaign)
     * rather than sweeping the feed. The runner then only comments on
     * this item, and spaces the comments across `windowMinutes`.
     */
    // When true this run bypasses the 5-minute per-post comment floor.
    // Stored on the run (not a hidden argument) so the admin UI can label
    // the run and a fast run is never mistaken for normal pacing.
    fastMode: { type: Boolean, default: false },
    targetContentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UnifiedContent",
      default: null,
      index: true,
    },
    windowMinutes: { type: Number, default: null },

    startedBy: { type: String, required: true },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    error: { type: String, default: null },

    /** Touched after every item; used to spot an abandoned run. */
    heartbeatAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: true }
);

BotTestRunSchema.index({ status: 1, createdAt: -1 });

BotTestRunSchema.statics.RUN_STATUSES = RUN_STATUSES;

module.exports = mongoose.model("BotTestRun", BotTestRunSchema);
