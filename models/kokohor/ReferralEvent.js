const mongoose = require("mongoose");

/**
 * Funnel events for a referral code: a link click on the website, an app
 * open from the link, an install attributed to it. Kept 90 days.
 *
 * `fingerprint` is a salted hash of the visitor's IP address — never the
 * address itself — and is what lets a click on the website be matched to
 * the first launch of a freshly installed app (deferred attribution).
 */
const ReferralEventSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, index: true },
    referrer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: { type: String, enum: ["click", "open", "install"], required: true },
    platform: { type: String, default: "unknown" },
    fingerprint: { type: String, default: null, index: true },
    deviceId: { type: String, default: null },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 90 },
  },
  { versionKey: false }
);

ReferralEventSchema.index({ fingerprint: 1, type: 1, createdAt: -1 });

module.exports = mongoose.model("KokohorReferralEvent", ReferralEventSchema);
