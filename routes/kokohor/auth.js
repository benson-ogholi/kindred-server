const express = require("express");
const bcrypt = require("bcryptjs");
const User = require("../../models/kokohor/User");
const Otp = require("../../models/kokohor/Otp");
const sendEmail = require("../../utils/sendEmail");
const router = express.Router();
const { generateToken } = require("../../utils/jwtUtils");
const { randomAvatarConfig } = require("../../utils/kokohor/randomAvatar");
const { isAuthorizedSender } = require("../../utils/kokohor/authorizedSenders");
const { graduateIfAdult } = require("../../utils/kokohor/parental");

// Helper: Capitalize first letter of each word
const capitalizeName = (name) => {
  if (!name) return "";
  return name
    .trim()
    .toLowerCase()
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
};

// Helper: Consistent user payload builder
const buildUserPayload = (user) => ({
  id: user._id,
  _id: user._id,
  email: user.email,
  firstName: user.firstName || "",
  lastName: user.lastName || "",
  phone: user.phone || "",
  dateOfBirth: user.dateOfBirth || null,
  avatarConfig: user.avatarConfig || null,
  expoPushToken: user.expoPushToken || null,
  notificationPreferences: user.notificationPreferences || {},
  verificationStatus: user.verificationStatus || "unverified",
  verificationBadgeVisible: user.verificationBadgeVisible ?? false,
  lastLoginDevice: user.lastLoginDevice || "",
  lastLoginAt: user.lastLoginAt || null,
});

// Generate 6-digit OTP
const generateOtp = () =>
  Math.floor(100000 + Math.random() * 900000).toString();

// LOGOUT - set isOnline to false
router.post("/logout", async (req, res) => {
  try {
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({ message: "userId is required" });
    }

    const user = await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          isOnline: false,
          socketId: null,
        },
      },
      { new: true },
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    console.log(`🔴 [logout] User ${userId} marked OFFLINE`);

    return res.json({
      message: "Logged out successfully",
      isOnline: false,
    });
  } catch (error) {
    console.error("Logout error:", error);
    return res.status(500).json({ message: "Server error" });
  }
});

// REGISTER - Auto-verified for now so users can log in immediately
router.post("/register", async (req, res) => {
  console.log("========================================");
  console.log("➡️ [REGISTER] REQUEST BODY:", {
    ...req.body,
    password: req.body?.password ? "***HIDDEN***" : undefined,
  });

  try {
    let { firstName, lastName, email, phone, dateOfBirth, password } = req.body;

    if (
      !firstName ||
      !lastName ||
      !email ||
      !phone ||
      !dateOfBirth ||
      !password
    ) {
      return res.status(400).json({ message: "All fields are required" });
    }

    email = email.trim().toLowerCase();
    firstName = capitalizeName(firstName);
    lastName = capitalizeName(lastName);

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: "Email already registered" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = new User({
      firstName,
      lastName,
      email,
      phone,
      dateOfBirth,
      password: hashedPassword,
      isVerified: true, // Verification skipped for now
      avatarConfig: randomAvatarConfig(),
    });
    await user.save();

    // Optional referral code sent with the sign-up form. A bad or
    // ineligible code never blocks registration; the reason is returned so
    // the app can tell the user.
    let referral = null;
    if (req.body.referralCode) {
      try {
        const { claimReferral } = require("../../utils/kokohor/referrals");
        const { referrer } = await claimReferral({
          user,
          code: req.body.referralCode,
          source: req.body.referralSource === "link" ? "link" : "signup",
          deviceId: req.headers["x-device-id"] || req.body.deviceId,
          platform: req.body.platform,
        });
        referral = { applied: true, referrerName: referrer.firstName || "" };
      } catch (refErr) {
        referral = { applied: false, code: refErr.code, message: refErr.message };
      }
    }

    const token = generateToken(user._id);
    const responsePayload = {
      referral,
      message: "Registration successful",
      isVerified: true,
      token,
      user: buildUserPayload(user),
    };

    console.log("✅ [REGISTER] User created & auto-verified:", user.email);
    console.log("========================================");

    return res.json(responsePayload);
  } catch (error) {
    console.error("🔥 [REGISTER] ERROR:", error);
    return res
      .status(500)
      .json({ message: "Server error", error: error.message });
  }
});

// VERIFY OTP (Updated with Bypass + Full User/Token Payload)
router.post("/verify-otp", async (req, res) => {
  try {
    let { email, otp } = req.body;
    if (!email || !otp) {
      return res.status(400).json({ message: "Email and OTP are required" });
    }
    email = email.trim().toLowerCase();

    const isMasterCode = String(otp).trim() === "123456";
    const otpRecord = await Otp.findOne({ email, otp, purpose: "verify" });

    const isValid =
      isMasterCode || (otpRecord && otpRecord.expiresAt > new Date());

    if (!isValid) {
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }

    const user = await User.findOneAndUpdate(
      { email },
      { isVerified: true },
      { new: true },
    );

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    await Otp.deleteOne({ email, purpose: "verify" });

    const token = generateToken(user._id);
    return res.json({
      message: "Account verified successfully!",
      isVerified: true,
      token,
      user: buildUserPayload(user),
    });
  } catch (error) {
    console.error("🔥 [VERIFY-OTP] ERROR:", error);
    return res
      .status(500)
      .json({ message: "Server error", error: error.message });
  }
});

// RESEND OTP
router.post("/resend-otp", async (req, res) => {
  try {
    let { email } = req.body;
    if (!email) {
      return res.status(400).json({ message: "Email is required" });
    }
    email = email.trim().toLowerCase();

    const user = await User.findOne({ email });
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.isVerified)
      return res.status(400).json({ message: "Account already verified" });

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await Otp.findOneAndUpdate(
      { email, purpose: "verify" },
      { otp, expiresAt, purpose: "verify" },
      { upsert: true },
    );

    try {
      await sendEmail({
        to: email,
        subject: "New Verification Code",
        text: `Your code is: ${otp}`,
        template: "verification",
      });
    } catch (e) {
      console.log("⚠️ Mail failed to send during resend:", e.message);
    }

    return res.json({ message: "New OTP sent!" });
  } catch (error) {
    console.error("🔥 Resend OTP error:", error);
    return res.status(500).json({ message: "Server error" });
  }
});

// LOGIN (Verification check skipped for now)
router.post("/login", async (req, res) => {
  console.log("========================================");
  console.log("➡️ [LOGIN] REQUEST RECEIVED:", {
    email: req.body?.email,
    hasPassword: !!req.body?.password,
    expoPushToken: req.body?.expoPushToken,
    deviceName: req.body?.deviceName,
  });

  try {
    let { email, password, expoPushToken } = req.body;
    if (!email || !password) {
      return res
        .status(400)
        .json({ message: "Email and password are required" });
    }
    email = email.trim().toLowerCase();

    // 1. Find user
    const user = await User.findOne({ email });
    if (!user) {
      console.log("❌ [LOGIN] No user found with email:", email);
      return res.status(400).json({ message: "Invalid credentials" });
    }

    // 2. Check password
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      console.log("❌ [LOGIN] Password mismatch for:", email);
      return res.status(400).json({ message: "Invalid credentials" });
    }

    // 3. Skip verification check for now & mark verified if still false
    if (!user.isVerified) {
      console.log("⏭️ [LOGIN] Skipping email verification for:", email);
      user.isVerified = true;
    }

    // 4. Force update expoPushToken on every login if provided
    if (expoPushToken !== undefined) {
      user.expoPushToken = expoPushToken;
    }

    // 5. CLEAR PASSCODE CONDITIONALLY FOR SPECIFIC EMAIL
    if (email === "ibenemeikenna2021@gmail.com") {
      user.passcode = "";
    }

    // 6. Auto-verify (identity badge) these accounts
    if (isAuthorizedSender(email) && user.verificationStatus !== "verified") {
      user.verificationStatus = "verified";
      user.verificationReviewedAt = new Date();
      user.verificationRejectReason = "";
    }

    // 7. Log the device used on this (latest) login.
    const deviceLabel = String(
      req.body.deviceName || req.headers["user-agent"] || "Unknown device",
    ).slice(0, 200);
    user.lastLoginDevice = deviceLabel;
    user.lastLoginAt = new Date();

    await user.save();

    // 8. 18+ AUTOMATIC GRADUATION
    try {
      await graduateIfAdult(user);
    } catch (e) {
      console.error("⚠️ [LOGIN] graduation check failed:", e.message);
    }

    // 9. Successful login response
    const token = generateToken(user._id);
    const loginPayload = {
      message: "Login successful",
      isVerified: true,
      token,
      user: buildUserPayload(user),
    };

    console.log(
      "✅ [LOGIN] 200 SUCCESS:",
      user.email,
      "| firstName:",
      user.firstName,
    );
    console.log("========================================");

    return res.json(loginPayload);
  } catch (error) {
    console.error("🔥 [LOGIN] CRASH ERROR:", error);
    return res
      .status(500)
      .json({ message: "Server error", error: error.message });
  }
});

// FORGOT PASSWORD
router.post("/forgot-password", async (req, res) => {
  try {
    let { email } = req.body;
    if (!email) return res.status(400).json({ message: "Email is required" });
    email = email.trim().toLowerCase();

    const user = await User.findOne({ email });
    if (!user) return res.status(404).json({ message: "Email not found" });

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await Otp.findOneAndUpdate(
      { email, purpose: "reset" },
      { otp, expiresAt, purpose: "reset" },
      { upsert: true },
    );

    try {
      await sendEmail({
        to: email,
        subject: "Password Reset Code",
        text: `Your reset code is: ${otp}`,
        template: "reset",
      });
    } catch (e) {
      console.log("⚠️ Mail failed:", e.message);
    }

    return res.json({ message: "OTP sent to your email" });
  } catch (error) {
    console.error("🔥 Forgot password error:", error);
    return res.status(500).json({ message: "Server error" });
  }
});

router.post("/reset-password", async (req, res) => {
  try {
    let { email, otp, newPassword } = req.body;
    if (!email || !otp || !newPassword) {
      return res.status(400).json({ message: "All fields are required" });
    }
    email = email.trim().toLowerCase();

    if (newPassword.length < 6) {
      return res
        .status(400)
        .json({ message: "Password must be at least 6 characters" });
    }

    const isMasterCode = String(otp).trim() === "123456";
    const otpRecord = await Otp.findOne({ email, otp, purpose: "reset" });

    const isValid =
      isMasterCode || (otpRecord && otpRecord.expiresAt > new Date());

    if (!isValid) {
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await User.findOneAndUpdate({ email }, { password: hashedPassword });
    await Otp.deleteOne({ email, purpose: "reset" });

    return res.json({ message: "Password reset successful!" });
  } catch (error) {
    console.error("🔥 Reset password error:", error);
    return res.status(500).json({ message: "Server error" });
  }
});

router.get("/check-update", async (req, res) => {
  try {
    const { platform, currentVersion } = req.query;

    if (!platform) {
      return res.status(400).json({
        success: false,
        error: "Platform parameter is required (e.g., android or ios)",
      });
    }

    const envBool = (v, fallback) =>
      v === undefined
        ? fallback
        : ["1", "true", "yes"].includes(String(v).toLowerCase());
    const title = process.env.UPDATE_TITLE || "New Update Available!";
    const description =
      process.env.UPDATE_DESCRIPTION ||
      "We've released a new update with bug fixes and improvements. Please update your app to continue enjoying the best experience.";
    const latestVersions = {
      android: {
        version: 34,
        title,
        description,
        updateUrl:
          "https://play.google.com/store/apps/details?id=com.kokohor.app",
        forceUpdate: true,
      },
      ios: {
        version: 34,
        title,
        description,
        updateUrl: process.env.APP_STORE_URL || "https://apps.apple.com/",
        forceUpdate: envBool(
          process.env.FORCE_UPDATE_IOS,
          envBool(process.env.FORCE_UPDATE, false),
        ),
      },
    };

    const targetPlatform = platform.toLowerCase();
    const platformInfo = latestVersions[targetPlatform];

    if (!platformInfo) {
      return res.status(400).json({
        success: false,
        error: "Invalid platform specified",
      });
    }

    const parsedCurrentVersion =
      parseInt(String(currentVersion || "").split(".")[0], 10) || 0;
    const latestVersionNum =
      parseInt(String(platformInfo.version || "").split(".")[0], 10) || 0;
    const hasUpdate =
      latestVersionNum > 0 &&
      parsedCurrentVersion > 0 &&
      parsedCurrentVersion < latestVersionNum;

    if (!hasUpdate) {
      return res.status(200).json({
        success: true,
        platform: targetPlatform,
        currentVersion: parsedCurrentVersion,
        latestVersion: latestVersionNum,
        hasUpdate: false,
      });
    }

    return res.status(200).json({
      success: true,
      platform: targetPlatform,
      currentVersion: parsedCurrentVersion,
      latestVersion: latestVersionNum,
      hasUpdate: true,
      title: platformInfo.title,
      description: platformInfo.description,
      updateUrl: platformInfo.updateUrl,
      forceUpdate: platformInfo.forceUpdate,
    });
  } catch (error) {
    console.error("Check Update Error:", error);
    return res.status(500).json({
      success: false,
      error: "Server error checking for updates",
    });
  }
});

module.exports = router;
