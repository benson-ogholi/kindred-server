const mongoose = require("mongoose");

/**
 * Referral reward rules (one document). Set in the app by the rewards
 * admins (REWARDS_ADMIN_EMAILS). Amounts are whole units of `currency`.
 */
const RewardSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "global", unique: true },
    currency: { type: String, default: "NGN" },
    // Paid to the referrer when a referred person qualifies (joins a family).
    referralBonus: { type: Number, default: 0, min: 0 },
    withdrawalsEnabled: { type: Boolean, default: false },
    minWithdrawal: { type: Number, default: 1000, min: 0 },
    maxWithdrawal: { type: Number, default: 50000, min: 0 },
    // Total a user may request in any rolling 24 hours (0 = no daily cap).
    dailyWithdrawalLimit: { type: Number, default: 0, min: 0 },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true }
);

RewardSettingsSchema.statics.get = async function () {
  return this.findOneAndUpdate(
    { key: "global" },
    { $setOnInsert: { key: "global" } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
};

module.exports = mongoose.model("KokohorRewardSettings", RewardSettingsSchema);
