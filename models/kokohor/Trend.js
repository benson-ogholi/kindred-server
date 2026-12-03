const mongoose = require("mongoose");

/**
 * Twitter/X-style trending topics.
 *
 * `volume` is a count of mentions we've actually seen, not a vanity number —
 * it's incremented when a post containing the hashtag is created, so the
 * ranking reflects real feed activity (bot and human alike). `rank` is
 * recomputed as a batch by the trends job rather than derived on read, so
 * every client sees the same ordering and positions don't shuffle between
 * two pages of the same list.
 */
const TREND_CATEGORIES = [
  "news",
  "sports",
  "music",
  "nollywood",
  "comedy",
  "food",
  "culture",
  "faith",
  "relationships",
  "general",
];

const TrendSchema = new mongoose.Schema(
  {
    /** Stored WITHOUT the leading '#', lowercased, so lookups are exact. */
    tag: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    /** Display form, preserving the original casing e.g. "SuperEagles". */
    label: {
      type: String,
      required: true,
      trim: true,
    },
    category: {
      type: String,
      enum: TREND_CATEGORIES,
      default: "general",
      index: true,
    },
    volume: {
      type: Number,
      default: 0,
      min: 0,
    },
    /** 1-based position; 0 means "not currently ranked". */
    rank: {
      type: Number,
      default: 0,
      index: true,
    },
    /** Short description shown under the tag, when there is one. */
    context: {
      type: String,
      default: null,
      trim: true,
    },
    region: {
      type: String,
      default: "Nigeria",
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    /** Set when a bot run created the trend, so purges can clean up. */
    createdByBot: {
      type: Boolean,
      default: false,
      index: true,
    },
    lastMentionedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

// The trends list query: active trends, best rank first.
TrendSchema.index({ isActive: 1, rank: 1 });
// Decay/cleanup queries walk by recency.
TrendSchema.index({ lastMentionedAt: -1 });

TrendSchema.statics.TREND_CATEGORIES = TREND_CATEGORIES;

module.exports = mongoose.model("Trend", TrendSchema);
