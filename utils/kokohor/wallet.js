const RewardSettings = require("../../models/kokohor/RewardSettings");
const Wallet = require("../../models/kokohor/Wallet");
const WalletTransaction = require("../../models/kokohor/WalletTransaction");

/**
 * Referral earnings: bonus credits, withdrawal requests and their payout.
 *
 * Money only moves inside the app's ledger here. Paying a withdrawal out
 * (a bank transfer) is done by a rewards admin outside the app, who then
 * marks the request paid — or rejects it, which returns the amount to the
 * user's balance.
 */

const DEFAULT_ADMINS = "bensonogholi@gmail.com,ikennaibenemee@gmail.com";
const adminEmails = () =>
  new Set(
    String(process.env.REWARDS_ADMIN_EMAILS || DEFAULT_ADMINS)
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  );

const isRewardsAdmin = (user) =>
  !!user?.email && adminEmails().has(String(user.email).trim().toLowerCase());

class WalletError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const getSettings = () => RewardSettings.get();

const getWallet = async (userId) =>
  Wallet.findOneAndUpdate(
    { user: userId },
    { $setOnInsert: { user: userId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

function notify(userId, title, body) {
  try {
    const { sendToUser } = require("../../services/kokohor/pushService");
    sendToUser(userId, { title, body, data: { type: "WALLET", router: "/wallet" } }).catch(() => {});
  } catch {}
}

const money = (n, currency) =>
  `${currency === "NGN" ? "₦" : `${currency} `}${Number(n || 0).toLocaleString("en-NG")}`;

/**
 * Pays the referrer the current bonus for a referral that just qualified.
 * At most once per referral (unique index), so calling it again is safe.
 */
// The unique index is what stops a double payment, so make sure it exists
// before the first credit (a fresh deploy builds indexes in the background).
let indexesReady = null;
const ensureIndexes = () => (indexesReady ||= WalletTransaction.init());

async function creditReferralBonus(referral) {
  try {
    await ensureIndexes();
    const settings = await getSettings();
    const amount = Math.floor(Number(settings.referralBonus) || 0);
    if (amount <= 0) return null;
    const referrer = referral.referrer?._id || referral.referrer;
    const referee = referral.referee?._id || referral.referee;
    let tx;
    try {
      tx = await WalletTransaction.create({
        user: referrer,
        type: "referral_bonus",
        amount,
        currency: settings.currency,
        status: "completed",
        referral: referral._id,
        referee,
        note: "Referral bonus",
      });
    } catch (err) {
      if (err?.code === 11000) return null; // already paid for this referral
      throw err;
    }
    await Wallet.updateOne(
      { user: referrer },
      { $inc: { balance: amount, totalEarned: amount }, $setOnInsert: { user: referrer } },
      { upsert: true }
    );
    notify(referrer, "You earned a referral bonus 🎉", `${money(amount, settings.currency)} was added to your wallet.`);
    return tx;
  } catch (err) {
    console.error("[wallet] creditReferralBonus failed:", err.message);
    return null;
  }
}

const cleanPayout = (p = {}) => ({
  bankName: String(p.bankName || "").trim().slice(0, 80),
  accountNumber: String(p.accountNumber || "").replace(/\D/g, "").slice(0, 20),
  accountName: String(p.accountName || "").trim().slice(0, 100),
});

/** Total requested in the last 24 h; with `beforeId`, only earlier requests. */
async function withdrawnLast24h(userId, beforeId) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [agg] = await WalletTransaction.aggregate([
    {
      $match: {
        user: userId,
        type: "withdrawal",
        status: { $in: ["pending", "paid"] },
        createdAt: { $gte: since },
        ...(beforeId ? { _id: { $lt: beforeId } } : {}),
      },
    },
    { $group: { _id: null, total: { $sum: { $abs: "$amount" } } } },
  ]);
  return agg?.total || 0;
}

async function requestWithdrawal(user, rawAmount, rawPayout) {
  const settings = await getSettings();
  const amount = Math.floor(Number(rawAmount));
  const payout = cleanPayout(rawPayout);
  const fmt = (n) => money(n, settings.currency);

  if (!settings.withdrawalsEnabled) {
    throw new WalletError(403, "Withdrawals are not open right now. Please check back later.");
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new WalletError(400, "Enter the amount you want to withdraw.");
  }
  if (amount < settings.minWithdrawal) {
    throw new WalletError(400, `The minimum withdrawal is ${fmt(settings.minWithdrawal)}.`);
  }
  if (settings.maxWithdrawal > 0 && amount > settings.maxWithdrawal) {
    throw new WalletError(400, `The most you can withdraw at once is ${fmt(settings.maxWithdrawal)}.`);
  }
  if (!payout.bankName || payout.accountNumber.length < 6 || !payout.accountName) {
    throw new WalletError(400, "Enter your bank name, account number and account name.");
  }
  if (settings.dailyWithdrawalLimit > 0) {
    const used = await withdrawnLast24h(user._id);
    if (used + amount > settings.dailyWithdrawalLimit) {
      const left = Math.max(0, settings.dailyWithdrawalLimit - used);
      throw new WalletError(
        400,
        left > 0
          ? `You can withdraw up to ${fmt(left)} more in the next 24 hours.`
          : `You've reached the ${fmt(settings.dailyWithdrawalLimit)} withdrawal limit for the last 24 hours.`
      );
    }
  }

  // Take it off the balance atomically: two requests at once can't overspend.
  const wallet = await Wallet.findOneAndUpdate(
    { user: user._id, balance: { $gte: amount } },
    { $inc: { balance: -amount, pending: amount } },
    { new: true }
  );
  if (!wallet) throw new WalletError(400, "Your balance is too low for that amount.");

  try {
    const tx = await WalletTransaction.create({
      user: user._id,
      type: "withdrawal",
      amount: -amount,
      currency: settings.currency,
      status: "pending",
      payout,
      note: "Withdrawal request",
    });
    // Two requests sent at the same moment can both pass the check above.
    // Recount now that this one is recorded; the later one gives way.
    if (settings.dailyWithdrawalLimit > 0) {
      const others = await withdrawnLast24h(user._id, tx._id);
      if (others + amount > settings.dailyWithdrawalLimit) {
        await WalletTransaction.deleteOne({ _id: tx._id, status: "pending" });
        await Wallet.updateOne({ user: user._id }, { $inc: { balance: amount, pending: -amount } });
        throw new WalletError(400, "You've reached the withdrawal limit for the last 24 hours.");
      }
    }
    return { tx, wallet };
  } catch (err) {
    if (err instanceof WalletError) throw err; // already rolled back above
    await Wallet.updateOne({ user: user._id }, { $inc: { balance: amount, pending: -amount } });
    throw err;
  }
}

/** action: "paid" | "rejected". */
async function resolveWithdrawal(txId, action, admin, note = "") {
  if (!["paid", "rejected"].includes(action)) throw new WalletError(400, "Unknown action.");
  const tx = await WalletTransaction.findOneAndUpdate(
    { _id: txId, type: "withdrawal", status: "pending" },
    {
      $set: {
        status: action,
        resolvedBy: admin?.email || "",
        resolvedAt: new Date(),
        ...(note ? { note: String(note).slice(0, 300) } : {}),
      },
    },
    { new: true }
  );
  if (!tx) throw new WalletError(404, "That request was not found or has already been handled.");
  const amount = Math.abs(tx.amount);
  if (action === "paid") {
    await Wallet.updateOne({ user: tx.user }, { $inc: { pending: -amount, totalWithdrawn: amount } });
    notify(tx.user, "Withdrawal paid ✅", `${money(amount, tx.currency)} has been sent to your bank account.`);
  } else {
    await Wallet.updateOne({ user: tx.user }, { $inc: { pending: -amount, balance: amount } });
    notify(
      tx.user,
      "Withdrawal not approved",
      `${money(amount, tx.currency)} is back in your wallet.${note ? ` ${String(note).slice(0, 120)}` : ""}`
    );
  }
  return tx;
}

module.exports = {
  WalletError,
  isRewardsAdmin,
  getSettings,
  getWallet,
  creditReferralBonus,
  requestWithdrawal,
  resolveWithdrawal,
};
