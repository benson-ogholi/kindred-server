const mongoose = require("mongoose");

/**
 * A scheduled bot reply to something a human said.
 *
 * When a person replies to a bot's comment, answering instantly is the
 * clearest possible tell that they're talking to software. So the reply is
 * queued here with a `dueAt` 1–5 minutes out and picked up by a worker,
 * which both reads naturally and survives a restart — an in-memory
 * setTimeout would simply vanish.
 *
 * `threadKey` is what stops a ping-pong loop: all turns in one exchange
 * share it, and `turn` counts how deep the exchange has gone.
 */
const TASK_STATUSES = ["pending", "sent", "skipped", "failed"];

const BotReplyTaskSchema = new mongoose.Schema(
  {
    contentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UnifiedContent",
      required: true,
      index: true,
    },
    /** The bot that will answer. */
    botId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    /** The human whose message triggered this. */
    humanId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

    /** The bot comment that was replied to, for conversational context. */
    botCommentText: { type: String, default: "" },
    /** What the human actually said. */
    humanCommentText: { type: String, default: "" },
    /** Identifies the human comment, so it is never answered twice. */
    humanCommentKey: { type: String, required: true, unique: true },

    /** Shared by every turn in one exchange. */
    threadKey: { type: String, required: true, index: true },
    /** 1 for the first bot answer, 2 for the next, and so on. */
    turn: { type: Number, default: 1 },

    dueAt: { type: Date, required: true, index: true },
    status: { type: String, enum: TASK_STATUSES, default: "pending", index: true },
    attempts: { type: Number, default: 0 },
    error: { type: String, default: null },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// The worker's query: everything due and still pending.
BotReplyTaskSchema.index({ status: 1, dueAt: 1 });

BotReplyTaskSchema.statics.TASK_STATUSES = TASK_STATUSES;

module.exports = mongoose.model("BotReplyTask", BotReplyTaskSchema);
