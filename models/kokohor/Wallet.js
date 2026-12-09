const mongoose = require("mongoose");

/** A user's referral earnings. Whole units of the reward currency. */
const WalletSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    balance: { type: Number, default: 0, min: 0 },
    // Requested but not yet paid out (already taken off `balance`).
    pending: { type: Number, default: 0, min: 0 },
    totalEarned: { type: Number, default: 0 },
    totalWithdrawn: { type: Number, default: 0 },
  },
  { timestamps: true }
);

module.exports = mongoose.model("KokohorWallet", WalletSchema);
