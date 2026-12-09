const express = require("express");
const mongoose = require("mongoose");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const RewardSettings = require("../../models/kokohor/RewardSettings");
const Wallet = require("../../models/kokohor/Wallet");
const WalletTransaction = require("../../models/kokohor/WalletTransaction");
const {
  WalletError,
  isRewardsAdmin,
  getSettings,
  getWallet,
  requestWithdrawal,
  resolveWithdrawal,
} = require("../../utils/kokohor/wallet");

/**
 * /api/v1/wallet
 *
 *   GET  /me                              balance, limits, history        (auth)
 *   POST /withdraw                        request a payout                (auth)
 *   GET  /admin                           settings + withdrawal queue     (rewards admin)
 *   PUT  /admin/settings                  bonus and withdrawal limits     (rewards admin)
 *   POST /admin/withdrawals/:id/:action   action = paid | rejected        (rewards admin)
 */
const router = express.Router();
router.use(protect);

const publicSettings = (s) => ({
  currency: s.currency,
  referralBonus: s.referralBonus,
  withdrawalsEnabled: s.withdrawalsEnabled,
  minWithdrawal: s.minWithdrawal,
  maxWithdrawal: s.maxWithdrawal,
  dailyWithdrawalLimit: s.dailyWithdrawalLimit,
});

const fail = (res, err, fallback) => {
  if (err instanceof WalletError) {
    return res.status(err.status).json({ success: false, message: err.message });
  }
  console.error(`🔥 [wallet] ${fallback}:`, err);
  return res.status(500).json({ success: false, message: fallback });
};

router.get("/me", async (req, res) => {
  try {
    const [settings, wallet, transactions] = await Promise.all([
      getSettings(),
      getWallet(req.user._id),
      WalletTransaction.find({ user: req.user._id })
        .sort({ createdAt: -1 })
        .limit(100)
        .populate("referee", "firstName lastName")
        .lean(),
    ]);
    res.json({
      success: true,
      isAdmin: isRewardsAdmin(req.user),
      settings: publicSettings(settings),
      wallet: {
        balance: wallet.balance,
        pending: wallet.pending,
        totalEarned: wallet.totalEarned,
        totalWithdrawn: wallet.totalWithdrawn,
      },
      transactions: transactions.map((t) => ({
        _id: String(t._id),
        type: t.type,
        amount: t.amount,
        currency: t.currency,
        status: t.status,
        note: t.note,
        createdAt: t.createdAt,
        resolvedAt: t.resolvedAt,
        referee: t.referee
          ? `${t.referee.firstName || ""} ${t.referee.lastName || ""}`.trim()
          : null,
        payout: t.payout?.accountNumber
          ? {
              bankName: t.payout.bankName,
              accountName: t.payout.accountName,
              accountNumber: `••••${t.payout.accountNumber.slice(-4)}`,
            }
          : null,
      })),
    });
  } catch (err) {
    fail(res, err, "Could not load your wallet.");
  }
});

router.post("/withdraw", async (req, res) => {
  try {
    const { tx, wallet } = await requestWithdrawal(req.user, req.body?.amount, req.body?.payout);
    res.json({
      success: true,
      message:
        "Withdrawal submitted for approval. Once approved, it is sent to your bank account within 24–72 hours. We'll notify you when it's paid.",
      transactionId: String(tx._id),
      wallet: { balance: wallet.balance, pending: wallet.pending },
    });
  } catch (err) {
    fail(res, err, "Could not request the withdrawal.");
  }
});

// ---- Rewards admins only ----
router.use("/admin", (req, res, next) => {
  if (!isRewardsAdmin(req.user)) {
    return res.status(403).json({ success: false, message: "Only rewards admins can do this." });
  }
  next();
});

router.get("/admin", async (req, res) => {
  try {
    const status = ["pending", "paid", "rejected"].includes(req.query.status)
      ? req.query.status
      : "pending";
    const [settings, withdrawals, totals] = await Promise.all([
      getSettings(),
      WalletTransaction.find({ type: "withdrawal", status })
        .sort({ createdAt: status === "pending" ? 1 : -1 })
        .limit(200)
        .populate("user", "firstName lastName email phone")
        .lean(),
      Wallet.aggregate([
        {
          $group: {
            _id: null,
            balance: { $sum: "$balance" },
            pending: { $sum: "$pending" },
            earned: { $sum: "$totalEarned" },
            withdrawn: { $sum: "$totalWithdrawn" },
          },
        },
      ]),
    ]);
    res.json({
      success: true,
      settings: { ...publicSettings(settings), updatedBy: settings.updatedBy, updatedAt: settings.updatedAt },
      totals: totals[0] || { balance: 0, pending: 0, earned: 0, withdrawn: 0 },
      withdrawals: withdrawals.map((t) => ({
        _id: String(t._id),
        amount: Math.abs(t.amount),
        currency: t.currency,
        status: t.status,
        createdAt: t.createdAt,
        resolvedAt: t.resolvedAt,
        resolvedBy: t.resolvedBy,
        note: t.note,
        payout: t.payout || {},
        user: t.user
          ? {
              _id: String(t.user._id),
              name: `${t.user.firstName || ""} ${t.user.lastName || ""}`.trim(),
              email: t.user.email || "",
              phone: t.user.phone || "",
            }
          : null,
      })),
    });
  } catch (err) {
    fail(res, err, "Could not load the rewards admin view.");
  }
});

router.put("/admin/settings", async (req, res) => {
  try {
    const b = req.body || {};
    const num = (v, name) => {
      if (v === undefined) return undefined;
      const n = Math.floor(Number(v));
      if (!Number.isFinite(n) || n < 0) throw new WalletError(400, `${name} must be 0 or more.`);
      return n;
    };
    const update = {
      referralBonus: num(b.referralBonus, "Referral bonus"),
      minWithdrawal: num(b.minWithdrawal, "Minimum withdrawal"),
      maxWithdrawal: num(b.maxWithdrawal, "Maximum withdrawal"),
      dailyWithdrawalLimit: num(b.dailyWithdrawalLimit, "Daily limit"),
      withdrawalsEnabled: typeof b.withdrawalsEnabled === "boolean" ? b.withdrawalsEnabled : undefined,
    };
    Object.keys(update).forEach((k) => update[k] === undefined && delete update[k]);
    const current = await getSettings();
    const next = { ...current, ...update };
    if (next.maxWithdrawal > 0 && next.minWithdrawal > next.maxWithdrawal) {
      throw new WalletError(400, "The minimum withdrawal can't be more than the maximum.");
    }
    const saved = await RewardSettings.findOneAndUpdate(
      { key: "global" },
      { $set: { ...update, updatedBy: req.user.email || "" } },
      { new: true, upsert: true }
    ).lean();
    res.json({ success: true, message: "Saved.", settings: publicSettings(saved) });
  } catch (err) {
    fail(res, err, "Could not save the settings.");
  }
});

router.post("/admin/withdrawals/:id/:action", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      throw new WalletError(404, "That request was not found.");
    }
    const tx = await resolveWithdrawal(req.params.id, req.params.action, req.user, req.body?.note);
    res.json({ success: true, status: tx.status });
  } catch (err) {
    fail(res, err, "Could not update the request.");
  }
});

module.exports = router;
