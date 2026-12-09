const mongoose = require("mongoose");

/**
 *   referral_bonus  credit when someone you referred qualifies
 *   withdrawal      payout request: pending → paid | rejected (refunded)
 *   adjustment      manual credit / debit by a rewards admin
 */
const WalletTransactionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: {
      type: String,
      enum: ["referral_bonus", "withdrawal", "adjustment"],
      required: true,
    },
    // Signed: credits positive, withdrawals negative.
    amount: { type: Number, required: true },
    currency: { type: String, default: "NGN" },
    status: {
      type: String,
      enum: ["completed", "pending", "paid", "rejected"],
      default: "completed",
      index: true,
    },
    // One bonus per referral, ever (unique, so a retry can't pay twice).
    referral: { type: mongoose.Schema.Types.ObjectId, ref: "KokohorReferral", default: undefined },
    referee: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },
    payout: {
      bankName: String,
      accountNumber: String,
      accountName: String,
    },
    note: { type: String, default: "" },
    resolvedBy: { type: String, default: "" },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

WalletTransactionSchema.index({ referral: 1 }, { unique: true, sparse: true });
WalletTransactionSchema.index({ user: 1, createdAt: -1 });

module.exports = mongoose.model("KokohorWalletTransaction", WalletTransactionSchema);
