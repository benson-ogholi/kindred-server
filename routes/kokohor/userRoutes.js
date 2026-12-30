const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs"); // Still required for hashing passcodes
const User = require("../../models/kokohor/User");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const webPush = require("../../services/kokohor/webPush");
const { uploadToBackblaze } = require("../../utils/uploadToBackblaze");
const multer = require("multer");
const upload = multer({ storage: multer.memoryStorage() });

// Save VoIP Token Route
router.post("/voip-token", protect, async (req, res) => {
  try {
    const { voipPushToken } = req.body;
    const userId = req.user._id;

    if (!voipPushToken) {
      return res.status(400).json({
        success: false,
        error: "Missing voipPushToken",
      });
    }

    const user = await User.findByIdAndUpdate(
      userId,
      { voipPushToken },
      { new: true }
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        error: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      voipPushToken: user.voipPushToken,
    });
  } catch (err) {
    console.error("[voip-token] error:", err);
    res.status(500).json({
      success: false,
      error: "Failed to save VoIP token",
    });
  }
});

// ---------------------------------------------------------------------------
// 🚫 BLOCK & SNOOZE (users and families) — see utils/kokohor/moderation.js
// ---------------------------------------------------------------------------
const mongooseLib = require("mongoose");
const FamilyModel = require("../../models/kokohor/Family");
const { activeSnoozes } = require("../../utils/kokohor/moderation");


async function moderationPayload(userId) {
  const u = await User.findById(userId)
    .select("blockedUsers blockedFamilies snoozes")
    .populate("blockedUsers", "firstName lastName profilePicture avatarConfig")
    .populate("blockedFamilies", "familyName familyPhoto")
    .lean();
  const snoozes = activeSnoozes(u);
  const userIds = snoozes.filter((s) => s.targetType === "user").map((s) => s.target);
  const familyIds = snoozes.filter((s) => s.targetType === "family").map((s) => s.target);
  const [users, families] = await Promise.all([
    User.find({ _id: { $in: userIds } }).select("firstName lastName profilePicture avatarConfig").lean(),
    FamilyModel.find({ _id: { $in: familyIds } }).select("familyName familyPhoto").lean(),
  ]);
  const nameFor = (s) => {
    if (s.targetType === "user") {
      const x = users.find((p) => String(p._id) === String(s.target));
      return x ? `${x.firstName || ""} ${x.lastName || ""}`.trim() : "User";
    }
    const f = families.find((p) => String(p._id) === String(s.target));
    return f?.familyName || "Family";
  };
  return {
    blockedUsers: (u?.blockedUsers || []).filter(Boolean),
    blockedFamilies: (u?.blockedFamilies || []).filter(Boolean),
    snoozes: snoozes.map((s) => ({
      targetType: s.targetType,
      target: String(s.target),
      until: s.until,
      name: nameFor(s),
    })),
  };
}

// GET /api/v1/users/moderation/me
router.get("/moderation/me", protect, async (req, res) => {
  try {
    res.json({ success: true, ...(await moderationPayload(req.user._id)) });
  } catch (err) {
    console.error("[moderation/me]", err);
    res.status(500).json({ message: "Failed to load block & snooze settings" });
  }
});

/**
 * POST /api/v1/users/moderation
 * body: { action: "block"|"unblock"|"snooze"|"unsnooze", targetType: "user"|"family",
 *         targetId, hours? (snooze only; default 8, max 1 year) }
 */
router.post("/moderation", protect, async (req, res) => {
  try {
    const { action, targetType, targetId } = req.body || {};
    if (!["block", "unblock", "snooze", "unsnooze"].includes(action)) {
      return res.status(400).json({ message: "Invalid action" });
    }
    if (!["user", "family"].includes(targetType)) {
      return res.status(400).json({ message: "targetType must be user or family" });
    }
    if (!mongooseLib.Types.ObjectId.isValid(targetId)) {
      return res.status(400).json({ message: "Invalid targetId" });
    }
    if (targetType === "user" && String(targetId) === String(req.user._id)) {
      return res.status(400).json({ message: "You can't block or snooze yourself" });
    }

    const field = targetType === "user" ? "blockedUsers" : "blockedFamilies";
    let update;
    if (action === "block") update = { $addToSet: { [field]: targetId } };
    if (action === "unblock") update = { $pull: { [field]: targetId } };
    if (action === "unsnooze") update = { $pull: { snoozes: { targetType, target: targetId } } };
    if (action === "snooze") {
      const hours = Math.min(Math.max(Number(req.body.hours) || 8, 0.25), 24 * 365);
      const until = new Date(Date.now() + hours * 3600 * 1000);
      // replace any existing snooze for this target
      await User.updateOne({ _id: req.user._id }, { $pull: { snoozes: { targetType, target: targetId } } });
      update = { $push: { snoozes: { targetType, target: targetId, until } } };
    }
    await User.updateOne({ _id: req.user._id }, update);

    res.json({ success: true, ...(await moderationPayload(req.user._id)) });
  } catch (err) {
    console.error("[moderation]", err);
    res.status(500).json({ message: "Failed to update block & snooze settings" });
  }
});

router.get("/profile", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("-password");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      success: true,
      user,
    });
  } catch (error) {
    console.error("🔥 Get Profile Error:", error);
    res.status(500).json({ message: "Server error fetching profile" });
  }
});

router.patch(
  "/profile-picture",
  protect,
  upload.single("image"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "Please upload an image" });
      }

      const folder = "profile-pictures";
      const imageUrl = await uploadToBackblaze(
        req.file.buffer,
        req.file.originalname,
        folder
      );

      const user = await User.findByIdAndUpdate(
        req.user._id,
        { profilePicture: imageUrl },
        { new: true }
      ).select("-password");

      res.status(200).json({
        success: true,
        message: "Profile picture updated successfully",
        profilePicture: imageUrl,
        user,
      });
    } catch (error) {
      console.error("🔥 Profile Picture Upload Error:", error);
      res.status(500).json({ message: "Server error uploading image" });
    }
  }
);

/**
 * DELETE /profile-picture — "Use Avatar" in the app.
 *
 * Clears the stored photo so every surface falls back to the user's
 * character avatar. The avatarConfig is left untouched, so turning the
 * toggle on and later uploading a new photo both work without losing the
 * avatar they customised.
 */
router.delete("/profile-picture", protect, async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.user._id,
      { profilePicture: null },
      { new: true }
    ).select("-password");
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    res.status(200).json({
      success: true,
      message: "Profile picture removed — your avatar is now shown.",
      user,
    });
  } catch (error) {
    console.error("🔥 [DELETE /profile-picture] Error:", error);
    res.status(500).json({ success: false, message: "Server error removing image" });
  }
});

router.patch("/profile", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (!user.privacySettings) user.privacySettings = {};
    if (!user.notificationPreferences)
      user.notificationPreferences = { push: {}, email: {}, sms: {} };

    const {
      firstName,
      lastName,
      phone,
      dateOfBirth,
      bio,
      email,
      expoPushToken,
      privacySettings,
      notificationPreferences,
    } = req.body;

    if (firstName !== undefined) user.firstName = firstName;
    if (lastName !== undefined) user.lastName = lastName;
    if (phone !== undefined) user.phone = phone;
    if (dateOfBirth !== undefined) user.dateOfBirth = dateOfBirth;
    if (bio !== undefined) user.bio = bio;
    if (expoPushToken !== undefined) user.expoPushToken = expoPushToken;

    if (email && email !== user.email) {
      const emailExists = await User.findOne({ email });
      if (emailExists)
        return res.status(400).json({ message: "Email already in use" });
      user.email = email;
    }

    if (privacySettings) {
      if (privacySettings.showNameInDonations !== undefined) {
        user.privacySettings.showNameInDonations =
          privacySettings.showNameInDonations;
      }
      if (privacySettings.showContactDetailsToFamily !== undefined) {
        user.privacySettings.showContactDetailsToFamily =
          privacySettings.showContactDetailsToFamily;
      }
    }

    if (notificationPreferences) {
      if (notificationPreferences.push?.enabled !== undefined)
        user.notificationPreferences.push.enabled =
          notificationPreferences.push.enabled;
      if (notificationPreferences.email?.enabled !== undefined)
        user.notificationPreferences.email.enabled =
          notificationPreferences.email.enabled;
      if (notificationPreferences.sms?.enabled !== undefined)
        user.notificationPreferences.sms.enabled =
          notificationPreferences.sms.enabled;

      if (notificationPreferences.donationNotifications !== undefined) {
        user.notificationPreferences.donationNotifications =
          notificationPreferences.donationNotifications;
      }
      if (notificationPreferences.withdrawalNotifications !== undefined) {
        user.notificationPreferences.withdrawalNotifications =
          notificationPreferences.withdrawalNotifications;
      }
    }

    const updatedUser = await user.save();
    const userResponse = updatedUser.toObject();
    delete userResponse.password;

    res.status(200).json({ success: true, user: userResponse });
  } catch (error) {
    console.error("🔥 Profile Update Error:", error);
    res.status(500).json({ message: "Server error" });
  }
});

// ==========================================
// 🔐 SET PASSCODE & BACKUP SECURITY QUESTION
// ==========================================
router.post("/set-passcode", protect, async (req, res) => {
  console.log(
    "🔵 [POST /set-passcode] Request received for user ID:",
    req.user._id
  );
  console.log("📦 Request Body:", {
    ...req.body,
    passcode: req.body.passcode ? "[PROTECTED]" : undefined,
  });

  try {
    const { passcode, backupQuestion, backupAnswer } = req.body;
    const userId = req.user._id;

    if (!passcode) {
      console.log(
        "❌ [POST /set-passcode] Validation failed: Passcode is missing"
      );
      return res.status(400).json({
        success: false,
        message: "Passcode is required",
      });
    }

    if (passcode.length < 4 || passcode.length > 6) {
      console.log(
        "❌ [POST /set-passcode] Validation failed: Passcode length invalid"
      );
      return res.status(400).json({
        success: false,
        message: "Passcode must be between 4 and 6 digits",
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      console.log("❌ [POST /set-passcode] User not found in database");
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const hashedPasscode = await bcrypt.hash(passcode, 10);
    user.passcode = hashedPasscode;

    if (backupQuestion && backupAnswer) {
      const formattedAnswer = backupAnswer.trim().toLowerCase();
      user.securityQuestion = backupQuestion.trim();
      user.securityAnswer = formattedAnswer;
      user.backupAnswer = formattedAnswer; // Storing to both properties to ensure support
      console.log(
        "✅ [POST /set-passcode] Security Question & Raw Answer configured."
      );
    } else {
      user.securityQuestion = null;
      user.securityAnswer = null;
      user.backupAnswer = null;
      console.log("⚠️ [POST /set-passcode] No security question provided.");
    }

    await user.save();
    console.log(
      "💾 [POST /set-passcode] Passcode and settings successfully saved for user:",
      userId
    );

    return res.status(200).json({
      success: true,
      message: "Passcode and security settings updated successfully!",
    });
  } catch (error) {
    console.error("🔥 [POST /set-passcode] Error:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// ==========================================
// ✏️ EDIT PASSCODE & SECURITY QUESTION
// ==========================================
router.patch("/edit-passcode", protect, async (req, res) => {
  console.log(
    "🟡 [PATCH /edit-passcode] Request received for user ID:",
    req.user._id
  );

  try {
    const {
      currentPasscode,
      newPasscode,
      newBackupQuestion,
      newBackupAnswer,
      removeSecurityQuestion,
    } = req.body;
    const userId = req.user._id;

    if (!currentPasscode) {
      console.log("❌ [PATCH /edit-passcode] Current passcode missing");
      return res.status(400).json({
        success: false,
        message: "Current passcode is required to make changes",
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      console.log("❌ [PATCH /edit-passcode] User not found");
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    if (!user.passcode) {
      console.log("❌ [PATCH /edit-passcode] No passcode set on user account");
      return res.status(400).json({
        success: false,
        message: "No passcode currently set. Please use /set-passcode first.",
      });
    }

    const isMatch = await bcrypt.compare(currentPasscode, user.passcode);
    if (!isMatch) {
      console.log(
        "❌ [PATCH /edit-passcode] Incorrect current passcode entered"
      );
      return res
        .status(400)
        .json({ success: false, message: "Incorrect current passcode" });
    }

    if (newPasscode) {
      if (newPasscode.length < 4 || newPasscode.length > 6) {
        console.log("❌ [PATCH /edit-passcode] New passcode length invalid");
        return res.status(400).json({
          success: false,
          message: "New passcode must be between 4 and 6 digits",
        });
      }
      user.passcode = await bcrypt.hash(newPasscode, 10);
      console.log("✅ [PATCH /edit-passcode] New passcode hashed and staged.");
    }

    if (removeSecurityQuestion) {
      user.securityQuestion = null;
      user.securityAnswer = null;
      user.backupAnswer = null;
      console.log("🗑️ [PATCH /edit-passcode] Security question removed.");
    } else if (newBackupQuestion !== undefined) {
      if (newBackupQuestion === "" || !newBackupAnswer) {
        user.securityQuestion = null;
        user.securityAnswer = null;
        user.backupAnswer = null;
        console.log(
          "🗑️ [PATCH /edit-passcode] Security question cleared due to empty input."
        );
      } else {
        const formattedAnswer = newBackupAnswer.trim().toLowerCase();
        user.securityQuestion = newBackupQuestion.trim();
        user.securityAnswer = formattedAnswer;
        user.backupAnswer = formattedAnswer;
        console.log(
          "✅ [PATCH /edit-passcode] New security question/answer staged."
        );
      }
    }

    await user.save();
    console.log(
      "💾 [PATCH /edit-passcode] Changes successfully saved for user:",
      userId
    );

    return res.status(200).json({
      success: true,
      message: "Passcode and security details updated successfully!",
    });
  } catch (error) {
    console.error("🔥 [PATCH /edit-passcode] Error:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

router.get("/", protect, async (req, res) => {
  try {
    // Bots are feed accounts, not people to find, invite or message — they
    // stay out of every user-discovery surface.
    const users = await User.find({ isBot: { $ne: true } }).select("-password");
    res.status(200).json({
      success: true,
      users,
    });
  } catch (error) {
    console.error("🔥 Get All Users Error:", error);
    res.status(500).json({ message: "Server error fetching users" });
  }
});

router.get("/:id", protect, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select("-password");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const showContact =
      user.privacySettings?.showContactDetailsToFamily !== false;

    const safeUser = {
      _id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      bio: user.bio,
      profilePicture: user.profilePicture,
      avatarConfig: user.avatarConfig,
      isVerified: user.isVerified,
      isBot: Boolean(user.isBot),
      ...(showContact && {
        email: user.email,
        phone: user.phone,
      }),
      privacySettings: user.privacySettings,
      notificationPreferences: user.notificationPreferences,
      savedFamilies: user.savedFamilies,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };

    res.json({
      success: true,
      user: safeUser,
    });
  } catch (error) {
    console.error("🔥 Fetch User Error:", error);
    res.status(500).json({ message: "Server error fetching user details" });
  }
});

// ==========================================
// 🔑 VERIFY PASSCODE & HANDLE FAILED ATTEMPTS
// ==========================================
/**
 * PATCH /users/notes-lock  { enabled, passcode }
 * Turns the passcode lock on Personal Notes on or off. Turning it OFF needs
 * the current passcode, so someone holding an unlocked phone can't quietly
 * remove it. Safety Net keeps its lock either way.
 */
router.patch("/notes-lock", protect, async (req, res) => {
  try {
    const enabled = req.body?.enabled !== false;
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    if (!enabled && user.passcode) {
      if (user.passcodeLockedUntil && new Date() < user.passcodeLockedUntil) {
        return res.status(429).json({
          success: false,
          message: "Too many wrong attempts. Try again later.",
        });
      }
      const ok = await bcrypt.compare(String(req.body?.passcode || ""), user.passcode);
      if (!ok) {
        return res.status(401).json({ success: false, message: "That passcode isn't right." });
      }
    }

    user.notesLockEnabled = enabled;
    await user.save();
    res.json({
      success: true,
      notesLockEnabled: enabled,
      message: enabled
        ? "Notes will ask for your passcode."
        : "Notes no longer ask for your passcode. Safety Net still does.",
    });
  } catch (err) {
    console.error("[users/notes-lock]", err);
    res.status(500).json({ success: false, message: "Couldn't update the Notes lock" });
  }
});

router.post("/verify-passcode", protect, async (req, res) => {
  console.log(
    "🔐 [POST /verify-passcode] Verification request received for user ID:",
    req.user._id
  );

  try {
    const { passcode, securityAnswer } = req.body;
    const userId = req.user._id;

    const user = await User.findById(userId);
    if (!user) {
      console.log("❌ [POST /verify-passcode] User not found");
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const isExempt = user.email === "ibenemeikenna2021@gmail.com";

    // Skip lockout expiration checks and enforcement for the exempt user
    if (
      !isExempt &&
      user.passcodeLockedUntil &&
      new Date() < new Date(user.passcodeLockedUntil)
    ) {
      const remainingMinutes = Math.ceil(
        (new Date(user.passcodeLockedUntil) - new Date()) / (1000 * 60)
      );
      console.log(
        `🔒 [POST /verify-passcode] Account is locked. ${remainingMinutes} mins remaining.`
      );
      return res.status(429).json({
        success: false,
        locked: true,
        message: `Account is locked due to multiple failed attempts. Try again in ${remainingMinutes} minutes.`,
      });
    }

    if (user.requiresSecurityQuestion || securityAnswer) {
      console.log(
        "🛡️ [POST /verify-passcode] Processing Security Question verification mode."
      );

      if (
        !user.securityQuestion ||
        (!user.securityAnswer && !user.backupAnswer)
      ) {
        console.log(
          "❌ [POST /verify-passcode] No security question configured on account."
        );
        return res.status(400).json({
          success: false,
          message: "No security question configured for recovery.",
        });
      }

      if (!securityAnswer) {
        console.log(
          "⚠️ [POST /verify-passcode] Security answer missing from request. Prompting user."
        );
        return res.status(400).json({
          success: false,
          requiresSecurityQuestion: true,
          securityQuestion: user.securityQuestion,
          message: "Please answer your security question.",
        });
      }

      const formattedInput = securityAnswer.trim().toLowerCase();
      const storedSecurityAns = user.securityAnswer
        ? user.securityAnswer.trim().toLowerCase()
        : "";
      const storedBackupAns = user.backupAnswer
        ? user.backupAnswer.trim().toLowerCase()
        : "";

      const isAnswerMatch =
        (storedSecurityAns && formattedInput === storedSecurityAns) ||
        (storedBackupAns && formattedInput === storedBackupAns);

      console.log(
        `🔎 [POST /verify-passcode] Security Answer Match Result: ${isAnswerMatch}`
      );

      if (!isAnswerMatch) {
        if (!isExempt) {
          const lockoutTime = new Date(Date.now() + 3 * 60 * 60 * 1000);
          user.passcodeLockedUntil = lockoutTime;
          user.passcodeAttempts = 0;
          user.requiresSecurityQuestion = false;
          user.isOnline = false;
          user.socketId = null;
          await user.save();
          console.log(
            "🚫 [POST /verify-passcode] Incorrect security answer. Account locked for 3 hours."
          );

          return res.status(403).json({
            success: true,
            locked: true,
            message:
              "Incorrect security answer. Account has been locked for 3 hours.",
          });
        } else {
          console.log(
            "🛡️ [EXEMPTION] Incorrect security answer for ibenemeikenna2021@gmail.com - Account lock bypassed!"
          );
          return res.status(400).json({
            success: false,
            message: "Incorrect security answer. Please try again.",
          });
        }
      }

      user.passcodeAttempts = 0;
      user.requiresSecurityQuestion = false;
      user.passcodeLockedUntil = null;
      await user.save();
      console.log(
        "🎉 [POST /verify-passcode] Security answer verified successfully!"
      );

      return res.status(200).json({
        success: true,
        message: "Passcode verified successfully via security question!",
      });
    }

    if (!passcode) {
      console.log("❌ [POST /verify-passcode] Passcode missing from request");
      return res
        .status(400)
        .json({ success: false, message: "Passcode is required" });
    }

    if (!user.passcode) {
      console.log("❌ [POST /verify-passcode] No passcode set on user account");
      return res
        .status(400)
        .json({ success: false, message: "No passcode set for this user." });
    }

    const isMatch = await bcrypt.compare(passcode, user.passcode);
    console.log(`🔎 [POST /verify-passcode] Passcode Match Result: ${isMatch}`);

    if (!isMatch) {
      user.passcodeAttempts = (user.passcodeAttempts || 0) + 1;
      console.log(
        `⚠️ [POST /verify-passcode] Incorrect passcode attempt count: ${user.passcodeAttempts}`
      );

      if (!isExempt && user.passcodeAttempts >= 3) {
        if (!user.securityQuestion) {
          console.log(
            "⚠️ [POST /verify-passcode] 3 failed attempts, but no security question set."
          );
          return res.status(401).json({
            success: false,
            message: "3 incorrect attempts. Please try again later.",
          });
        }

        user.requiresSecurityQuestion = true;
        await user.save();
        console.log(
          "🚨 [POST /verify-passcode] 3 failed attempts reached. Triggering security question recovery."
        );

        return res.status(401).json({
          success: false,
          requiresSecurityQuestion: true,
          securityQuestion: user.securityQuestion,
          message:
            "3 incorrect attempts. Please answer your security question to continue.",
        });
      } else if (isExempt && user.passcodeAttempts >= 3) {
        console.log(
          "🛡️ [EXEMPTION] 3+ failed passcode attempts reached for ibenemeikenna2021@gmail.com - Forcing security question prompt without locking out!"
        );
        user.requiresSecurityQuestion = true;
        await user.save();
        return res.status(401).json({
          success: false,
          requiresSecurityQuestion: true,
          securityQuestion:
            user.securityQuestion || "What is your security question?",
          message: "Incorrect passcode. Please answer your security question.",
        });
      }

      await user.save();
      const remainingAttempts = 3 - user.passcodeAttempts;
      return res.status(400).json({
        success: false,
        message: `Incorrect passcode. You have ${remainingAttempts} attempt(s) remaining.`,
      });
    }

    user.passcodeAttempts = 0;
    user.requiresSecurityQuestion = false;
    user.passcodeLockedUntil = null;
    await user.save();
    console.log("🎉 [POST /verify-passcode] Passcode verified successfully!");

    return res.status(200).json({
      success: true,
      message: "Passcode verified successfully!",
    });
  } catch (error) {
    console.error("🔥 [POST /verify-passcode] Error:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

// Browser notifications (services/kokohor/webPush.js).
router.get("/web-push/key", protect, async (req, res) => {
  try {
    res.json({ success: true, publicKey: await webPush.getPublicKey() });
  } catch (error) {
    console.error("[GET /web-push/key]", error.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

router.post("/web-push", protect, async (req, res) => {
  try {
    const saved = await webPush.subscribe(req.user._id, req.body?.subscription);
    if (!saved) return res.status(400).json({ success: false, message: "Invalid subscription" });
    res.json({ success: true });
  } catch (error) {
    console.error("[POST /web-push]", error.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

router.delete("/web-push", protect, async (req, res) => {
  try {
    await webPush.unsubscribe(req.user._id, req.body?.endpoint);
    res.json({ success: true });
  } catch (error) {
    console.error("[DELETE /web-push]", error.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

router.patch("/push-token", protect, async (req, res) => {
  try {
    const { expoPushToken } = req.body;

    if (!expoPushToken) {
      return res.status(400).json({ message: "expoPushToken is required" });
    }

    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.expoPushToken = expoPushToken;
    const platform = String(req.body.platform || "").toLowerCase();
    if (platform === "ios" || platform === "android") user.pushPlatform = platform;
    await user.save();

    res.status(200).json({
      success: true,
      message: "Expo push token updated successfully",
      expoPushToken: user.expoPushToken,
    });
  } catch (error) {
    console.error("🔥 Update Expo Push Token Error:", error);
    res.status(500).json({ message: "Server error updating push token" });
  }
});

/**
 * Registers this device's PushKit (VoIP) token, which is what lets an iPhone
 * ring for an incoming call while the app is closed or the phone is locked.
 *
 * This replaces the old POST /voip-token in routes/kokohor/user.js, which
 * was never mounted (the app's request always 404'd) and trusted a `userId`
 * from the body instead of the signed-in user.
 */
router.post("/voip-token", protect, async (req, res) => {
  try {
    const token = String(req.body.voipPushToken || "").trim();
    const type = String(req.body.type || "APNS_VOIP");
    const voipEnabled = require("../../services/kokohor/voipPush").isConfigured();
    // Only APNs VoIP tokens are stored: Android rings through its own
    // high-priority data push and does not need one.
    if (type !== "APNS_VOIP") {
      return res.json({ success: true, stored: false, voipEnabled });
    }
    if (!/^[0-9a-fA-F]{32,200}$/.test(token)) {
      return res
        .status(400)
        .json({ success: false, message: "A valid voipPushToken is required" });
    }
    // One device, one account: a token left on a previous account would
    // ring that account's calls on this phone.
    await User.updateMany(
      { voipPushToken: token, _id: { $ne: req.user._id } },
      { $unset: { voipPushToken: "" } }
    );
    await User.updateOne(
      { _id: req.user._id },
      { $set: { voipPushToken: token, pushPlatform: "ios" } }
    );
    res.json({ success: true, stored: true, voipEnabled });
  } catch (error) {
    console.error("🔥 [POST /voip-token] Error:", error);
    res.status(500).json({ success: false, message: "Could not save the call token" });
  }
});

// ==========================================
// 📌 PIN / UNPIN CHATS (max 3)
// ==========================================
router.post("/pin-chat", protect, async (req, res) => {
  try {
    const { chatId } = req.body;
    if (!chatId) return res.status(400).json({ success: false, message: "chatId is required" });

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const already = (user.pinnedChats || []).includes(chatId);
    if (already) {
      return res.status(200).json({ success: true, pinnedChats: user.pinnedChats });
    }
    if ((user.pinnedChats || []).length >= 3) {
      return res.status(400).json({
        success: false,
        message: "You can only pin up to 3 chats. Unpin one to pin another.",
      });
    }
    user.pinnedChats = [...(user.pinnedChats || []), chatId];
    await user.save();
    res.status(200).json({ success: true, pinnedChats: user.pinnedChats });
  } catch (error) {
    console.error("🔥 [POST /pin-chat] Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

router.post("/unpin-chat", protect, async (req, res) => {
  try {
    const { chatId } = req.body;
    if (!chatId) return res.status(400).json({ success: false, message: "chatId is required" });

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $pull: { pinnedChats: chatId } },
      { new: true }
    );
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    res.status(200).json({ success: true, pinnedChats: user.pinnedChats });
  } catch (error) {
    console.error("🔥 [POST /unpin-chat] Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ==========================================
// ⭐ FAVORITES
// ==========================================
router.post("/favorite", protect, async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) return res.status(400).json({ success: false, message: "userId is required" });
    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $addToSet: { favoriteUserIds: userId } },
      { new: true }
    );
    res.status(200).json({ success: true, favoriteUserIds: user.favoriteUserIds });
  } catch (error) {
    console.error("🔥 [POST /favorite] Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

router.post("/unfavorite", protect, async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) return res.status(400).json({ success: false, message: "userId is required" });
    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $pull: { favoriteUserIds: userId } },
      { new: true }
    );
    res.status(200).json({ success: true, favoriteUserIds: user.favoriteUserIds });
  } catch (error) {
    console.error("🔥 [POST /unfavorite] Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ==========================================
// 🔄 CHAT RESET (Profile) — clears pins and chat-specific favorites/mutes
// without touching posts, families, or the account itself.
// ==========================================
router.post("/chat-reset", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    user.pinnedChats = [];
    user.favoriteUserIds = [];
    await user.save();

    res.status(200).json({ success: true, message: "Chat settings have been reset." });
  } catch (error) {
    console.error("🔥 [POST /chat-reset] Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ==========================================
// ✅ IDENTITY VERIFICATION (profile badge)
// ==========================================
router.post("/verification/submit", protect, async (req, res) => {
  try {
    const { note } = req.body;
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    if (user.verificationStatus === "verified") {
      return res.status(400).json({ success: false, message: "Account is already verified" });
    }

    user.verificationStatus = "pending";
    user.verificationNote = String(note || "").slice(0, 500);
    user.verificationSubmittedAt = new Date();
    user.verificationRejectReason = "";
    await user.save();

    res.status(200).json({ success: true, verificationStatus: user.verificationStatus });
  } catch (error) {
    console.error("🔥 [POST /verification/submit] Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// Toggle whether the verified badge actually shows (default: visible).
router.patch("/verification/badge-visibility", protect, async (req, res) => {
  try {
    const { visible } = req.body;
    const user = await User.findByIdAndUpdate(
      req.user._id,
      { verificationBadgeVisible: visible !== false },
      { new: true }
    );
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    res.status(200).json({ success: true, verificationBadgeVisible: user.verificationBadgeVisible });
  } catch (error) {
    console.error("🔥 [PATCH /verification/badge-visibility] Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ==========================================
// 🧑‍🎨 CHARACTER AVATAR — randomized at signup, editable any time
// ==========================================
const AVATAR_FIELDS = [
  "style", "skinTone", "backgroundColor", "hairstyle", "hairColor",
  "glasses", "headwear", "extra", "outfit", "outfitColor", "expression",
];

router.patch("/avatar-config", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const current = user.avatarConfig?.toObject?.() || user.avatarConfig || {};
    const next = { ...current };
    for (const field of AVATAR_FIELDS) {
      if (req.body[field] !== undefined) next[field] = req.body[field];
    }
    user.avatarConfig = next;
    await user.save();

    res.status(200).json({ success: true, avatarConfig: user.avatarConfig });
  } catch (error) {
    console.error("🔥 [PATCH /avatar-config] Error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

module.exports = router;
