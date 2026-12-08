const express = require("express");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const User = require("../../models/kokohor/User");
const Referral = require("../../models/kokohor/Referral");
const ReferralEvent = require("../../models/kokohor/ReferralEvent");
const {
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
} = require("../../utils/kokohor/referrals");

/**
 * /api/v1/referrals
 *
 *   GET  /me              my code, link, totals and history        (auth)
 *   POST /claim           apply someone's code to my account       (auth)
 *   GET  /lookup/:code    who a code belongs to (first name only)  (public)
 *   POST /event           app open / install from a referral link  (public)
 *   POST /resolve         deferred attribution on first launch     (public)
 */
const router = express.Router();

const deviceIdOf = (req) =>
  String(req.headers["x-device-id"] || req.body?.deviceId || "").trim().slice(0, 120) || null;

router.get("/me", protect, async (req, res) => {
  try {
    const code = await ensureReferralCode(req.user._id);

    // Remember the devices this account uses, so its own code can't be
    // redeemed by a second account on the same phone.
    const deviceId = deviceIdOf(req);
    if (deviceId) {
      await User.updateOne(
        { _id: req.user._id },
        { $addToSet: { deviceIds: deviceId } }
      ).catch(() => {});
    }

    const referrals = await Referral.find({ referrer: req.user._id })
      .sort({ createdAt: -1 })
      .limit(200)
      .populate("referee", "firstName lastName profilePicture avatarConfig")
      .lean();
    await refreshQualification(referrals);

    const [clicks, opens, installs] = await Promise.all(
      ["click", "open", "install"].map((type) =>
        ReferralEvent.countDocuments({ referrer: req.user._id, type })
      )
    );

    const me = await User.findById(req.user._id)
      .select("referredBy referredAt createdAt")
      .populate("referredBy", "firstName lastName")
      .lean();
    const ageDays = (Date.now() - new Date(me.createdAt).getTime()) / 86400000;

    res.json({
      success: true,
      code,
      link: referralLink(code),
      stats: {
        clicks,
        opens,
        installs,
        signedUp: referrals.length,
        qualified: referrals.filter((r) => r.status === "qualified").length,
        pending: referrals.filter((r) => r.status === "signed_up").length,
      },
      referredBy: me.referredBy
        ? {
            name: `${me.referredBy.firstName || ""} ${me.referredBy.lastName || ""}`.trim(),
            at: me.referredAt,
          }
        : null,
      canEnterCode: !me.referredBy && ageDays <= CLAIM_WINDOW_DAYS,
      claimWindowDays: CLAIM_WINDOW_DAYS,
      history: referrals.map((r) => ({
        _id: String(r._id),
        status: r.status,
        source: r.source,
        joinedAt: r.createdAt,
        qualifiedAt: r.qualifiedAt,
        user: r.referee
          ? {
              _id: String(r.referee._id),
              name: `${r.referee.firstName || ""} ${r.referee.lastName || ""}`.trim(),
              profilePicture: r.referee.profilePicture || "",
              avatarConfig: r.referee.avatarConfig || null,
            }
          : { _id: "", name: "Deleted account", profilePicture: "" },
      })),
    });
  } catch (err) {
    console.error("🔥 [GET /referrals/me]", err);
    res.status(500).json({ success: false, message: "Could not load your referrals." });
  }
});

router.post("/claim", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .select("firstName lastName email phone referredBy createdAt")
      .lean();
    const source = ["link", "code", "deferred", "signup"].includes(req.body?.source)
      ? req.body.source
      : "code";
    const { referrer } = await claimReferral({
      user,
      code: req.body?.code,
      source,
      deviceId: deviceIdOf(req),
      platform: platformOf(req),
    });
    res.json({
      success: true,
      message: `You joined with ${referrer.firstName || "a friend"}'s invite.`,
      referredBy: {
        name: `${referrer.firstName || ""} ${referrer.lastName || ""}`.trim(),
      },
    });
  } catch (err) {
    if (err instanceof ReferralError) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    console.error("🔥 [POST /referrals/claim]", err);
    res.status(500).json({ success: false, message: "Could not apply the referral code." });
  }
});

router.get("/lookup/:code", async (req, res) => {
  try {
    const found = await findReferrerByCode(req.params.code);
    if (!found) return res.status(404).json({ success: false, message: "Code not found" });
    // First name only: a code must not become a way to look people up.
    res.json({
      success: true,
      code: found.code,
      referrer: { firstName: found.referrer.firstName || "A friend" },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Lookup failed" });
  }
});

router.post("/event", async (req, res) => {
  const type = req.body?.type === "install" ? "install" : "open";
  const code = normalizeCode(req.body?.code);
  if (!code) return res.status(400).json({ success: false, message: "code is required" });
  const found = await recordEvent(req, code, type, { deviceId: deviceIdOf(req) });
  res.json({ success: !!found });
});

router.post("/resolve", async (req, res) => {
  try {
    const code = await resolveDeferredCode(req);
    if (!code) return res.json({ success: true, code: null });
    await recordEvent(req, code, "install", { deviceId: deviceIdOf(req) });
    res.json({ success: true, code });
  } catch (err) {
    res.json({ success: true, code: null });
  }
});

module.exports = router;
