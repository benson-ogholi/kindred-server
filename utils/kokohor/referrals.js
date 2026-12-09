const crypto = require("crypto");
const User = require("../../models/kokohor/User");
const Family = require("../../models/kokohor/Family");
const Referral = require("../../models/kokohor/Referral");
const ReferralEvent = require("../../models/kokohor/ReferralEvent");

/**
 * Referral rules, in one place so signup and the in-app "enter a code"
 * screen behave identically.
 */

// No 0/O/1/I/L: codes get read aloud and typed by hand.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const CLAIM_WINDOW_DAYS = Number(process.env.REFERRAL_CLAIM_WINDOW_DAYS || 30);
const SHARE_BASE = (
  process.env.SHARE_BASE_URL || "https://www.kokohorcircle.com"
).replace(/\/$/, "");

const normalizeCode = (raw) =>
  String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 16);

const referralLink = (code) => `${SHARE_BASE}/r/${code}`;

function randomCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** Returns the user's code, creating it on first use. */
async function ensureReferralCode(userId) {
  const existing = await User.findById(userId).select("referralCode").lean();
  if (!existing) return null;
  if (existing.referralCode) return existing.referralCode;
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = randomCode();
    try {
      const res = await User.updateOne(
        { _id: userId, $or: [{ referralCode: null }, { referralCode: { $exists: false } }] },
        { $set: { referralCode: code } }
      );
      if (res.modifiedCount) return code;
      // Someone else set it between the read and the write.
      const again = await User.findById(userId).select("referralCode").lean();
      if (again?.referralCode) return again.referralCode;
    } catch (err) {
      if (err?.code !== 11000) throw err; // duplicate code → try another
    }
  }
  throw new Error("Could not allocate a referral code");
}

/** Salted hash of the caller's IP; the raw address is never stored. */
function fingerprintOf(req) {
  const ip =
    String(req.headers["cf-connecting-ip"] || "") ||
    String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.ip ||
    "";
  if (!ip) return null;
  return crypto
    .createHash("sha256")
    .update(`${process.env.JWT_SECRET || "kokohor"}|${ip}`)
    .digest("hex")
    .slice(0, 40);
}

function platformOf(req) {
  const hinted = String(req.body?.platform || req.query?.platform || "").toLowerCase();
  if (hinted === "ios" || hinted === "android") return hinted;
  const ua = String(req.headers["user-agent"] || "");
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  return "web";
}

async function findReferrerByCode(rawCode) {
  const code = normalizeCode(rawCode);
  if (code.length < 4) return null;
  const referrer = await User.findOne({ referralCode: code })
    .select("firstName lastName profilePicture referralCode phone email deviceIds referredBy isBot")
    .lean();
  return referrer ? { code, referrer } : null;
}

async function recordEvent(req, rawCode, type, extra = {}) {
  try {
    const found = await findReferrerByCode(rawCode);
    if (!found) return null;
    await ReferralEvent.create({
      code: found.code,
      referrer: found.referrer._id,
      type,
      platform: platformOf(req),
      fingerprint: fingerprintOf(req),
      deviceId: extra.deviceId || null,
    });
    return found;
  } catch (err) {
    console.error("[referrals] recordEvent failed:", err.message);
    return null;
  }
}

class ReferralError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const samePhone = (a, b) => {
  const digits = (v) => String(v || "").replace(/\D/g, "").slice(-10);
  return digits(a).length >= 7 && digits(a) === digits(b);
};

/**
 * Attaches `user` to the owner of `rawCode`. Throws ReferralError with a
 * message fit to show the user whenever a rule is broken:
 *
 *   INVALID_CODE      no such code
 *   SELF_REFERRAL     own code, own phone/email, or a device the referrer uses
 *   ALREADY_REFERRED  this account already has a referrer
 *   CIRCULAR          the referrer was referred by this very account
 *   TOO_LATE          the account is older than the claim window
 *   DUPLICATE_DEVICE  another account on this device was already referred
 */
async function claimReferral({ user, code: rawCode, source = "code", deviceId, platform }) {
  const found = await findReferrerByCode(rawCode);
  if (!found) {
    throw new ReferralError(404, "INVALID_CODE", "That referral code was not found. Check it and try again.");
  }
  const { code, referrer } = found;
  const me = String(user._id);
  const device = deviceId ? String(deviceId).slice(0, 120) : null;

  if (String(referrer._id) === me) {
    throw new ReferralError(400, "SELF_REFERRAL", "You can't use your own referral code.");
  }
  if (
    (user.email && referrer.email && user.email.toLowerCase() === referrer.email.toLowerCase()) ||
    samePhone(user.phone, referrer.phone) ||
    (device && (referrer.deviceIds || []).includes(device))
  ) {
    throw new ReferralError(
      400,
      "SELF_REFERRAL",
      "This code belongs to an account that uses the same phone or device, so it can't be applied here."
    );
  }
  if (user.referredBy) {
    throw new ReferralError(409, "ALREADY_REFERRED", "A referral code has already been applied to your account.");
  }
  if (referrer.referredBy && String(referrer.referredBy) === me) {
    throw new ReferralError(400, "CIRCULAR", "You referred this person, so you can't use their code.");
  }
  const ageDays = (Date.now() - new Date(user.createdAt || Date.now()).getTime()) / 86400000;
  if (ageDays > CLAIM_WINDOW_DAYS) {
    throw new ReferralError(
      400,
      "TOO_LATE",
      `Referral codes can only be applied within ${CLAIM_WINDOW_DAYS} days of joining.`
    );
  }
  if (device) {
    const dup = await Referral.exists({ deviceId: device, referee: { $ne: user._id } });
    if (dup) {
      throw new ReferralError(
        409,
        "DUPLICATE_DEVICE",
        "A referral has already been counted for this device."
      );
    }
  }

  let referral;
  try {
    referral = await Referral.create({
      referrer: referrer._id,
      referee: user._id,
      code,
      source,
      deviceId: device,
      platform: platform || null,
    });
  } catch (err) {
    if (err?.code === 11000) {
      throw new ReferralError(409, "ALREADY_REFERRED", "A referral code has already been applied to your account.");
    }
    throw err;
  }
  await User.updateOne(
    { _id: user._id },
    { $set: { referredBy: referrer._id, referredAt: new Date() } }
  );
  await refreshQualification([referral]);

  // Best-effort heads-up to the referrer; never fails the claim.
  try {
    const { sendToUser } = require("../../services/kokohor/pushService");
    const name = `${user.firstName || ""} ${user.lastName || ""}`.trim() || "Someone";
    sendToUser(referrer._id, {
      title: "Your invite worked 🎉",
      body: `${name} joined Kokohor with your link.`,
      data: { type: "REFERRAL_JOINED", router: "/referrals" },
    }).catch(() => {});
  } catch {}

  return { referral, referrer };
}

/**
 * Marks signed-up referrals as qualified once the new member belongs to a
 * family. Checked lazily (on claim and whenever the referrer opens their
 * referral screen) so no other route has to know about referrals.
 */
async function refreshQualification(referrals) {
  const open = referrals.filter((r) => r.status === "signed_up");
  if (!open.length) return referrals;
  const refereeIds = open.map((r) => r.referee?._id || r.referee);
  const families = await Family.find({ members: { $in: refereeIds } })
    .select("members")
    .lean();
  const inFamily = new Set();
  families.forEach((f) => (f.members || []).forEach((m) => inFamily.add(String(m))));
  const now = new Date();
  const qualified = open.filter((r) => inFamily.has(String(r.referee?._id || r.referee)));
  if (qualified.length) {
    await Referral.updateMany(
      { _id: { $in: qualified.map((r) => r._id) }, status: "signed_up" },
      { $set: { status: "qualified", qualifiedAt: now } }
    );
    qualified.forEach((r) => {
      r.status = "qualified";
      r.qualifiedAt = now;
    });
    // Pay the referrer's bonus (once per referral; a no-op while it is 0).
    const { creditReferralBonus } = require("./wallet");
    for (const r of qualified) await creditReferralBonus(r);
  }
  return referrals;
}

/**
 * Deferred attribution: the code clicked most recently from this network in
 * the last 48 hours — but only when it is unambiguous (one distinct code).
 */
async function resolveDeferredCode(req) {
  const fingerprint = fingerprintOf(req);
  if (!fingerprint) return null;
  const since = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const clicks = await ReferralEvent.find({
    fingerprint,
    type: "click",
    createdAt: { $gte: since },
  })
    .sort({ createdAt: -1 })
    .limit(20)
    .select("code")
    .lean();
  const codes = [...new Set(clicks.map((c) => c.code))];
  return codes.length === 1 ? codes[0] : null;
}

module.exports = {
  CLAIM_WINDOW_DAYS,
  ReferralError,
  normalizeCode,
  referralLink,
  ensureReferralCode,
  findReferrerByCode,
  recordEvent,
  claimReferral,
  refreshQualification,
  resolveDeferredCode,
  platformOf,
};
