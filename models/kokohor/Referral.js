const mongoose = require("mongoose");

/**
 * One row per referred person. `referee` is unique: a person can only ever
 * be referred once, whoever's link they used and however many times they
 * try (this index is what makes that true under concurrent requests).
 */
const ReferralSchema = new mongoose.Schema(
  {
    referrer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    referee: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    code: { type: String, required: true, index: true },
    // How the code reached the app.
    source: {
      type: String,
      enum: ["link", "code", "deferred", "signup"],
      default: "code",
    },
    // signed_up: account created with the code.
    // qualified: the new member has joined or created a family (a real,
    //            active user) — the conversion that counts.
    status: { type: String, enum: ["signed_up", "qualified"], default: "signed_up", index: true },
    qualifiedAt: { type: Date, default: null },
    deviceId: { type: String, default: null, index: true },
    platform: { type: String, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model("KokohorReferral", ReferralSchema);
