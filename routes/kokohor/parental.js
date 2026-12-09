const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const crypto = require("crypto");

const { protect } = require("../../middlewares/kokohor/authMiddleware");
const User = require("../../models/kokohor/User");
const ChildInvite = require("../../models/kokohor/ChildInvite");
const { ParentalAuditLog } = require("../../models/kokohor/ParentalAuditLog");
const { generateToken } = require("../../utils/jwtUtils");
const sendEmail = require("../../utils/sendEmail");
const { randomAvatarConfig } = require("../../utils/kokohor/randomAvatar");
const {
  ageFromDob,
  currentChildAge,
  isManagedChild,
  graduateIfAdult,
  refreshMinorFlag,
  logParentalEvent,
  inQuietHours,
  isValidTimeZone,
  screenTimeState,
  recordScreenTime,
} = require("../../utils/kokohor/parental");

const OTP_TTL_MS = 15 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
const MAX_PIN_ATTEMPTS = 5;
const MINUTES_CAP = 24 * 60;
const CHILD_SELECT =
  "firstName lastName email profilePicture avatarConfig parentalProfile createdAt";

const sixDigitOtp = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");

/** Shape of a child in the parent's dashboard. */
const serializeChild = (child) => ({
  _id: child._id,
  firstName: child.firstName,
  lastName: child.lastName,
  email: child.email,
  profilePicture: child.profilePicture || null,
  avatarConfig: child.avatarConfig || null,
  age: currentChildAge(child),
  dateOfBirth: child.parentalProfile?.childDateOfBirth || null,
  isMinor: !!child.parentalProfile?.isMinor,
  graduatedAt: child.parentalProfile?.graduatedAt || null,
  onboardingComplete: !!child.parentalProfile?.onboardingComplete,
  restrictions: child.parentalProfile?.restrictions || {},
  trustedContacts: child.parentalProfile?.trustedContacts || [],
  timezone: child.parentalProfile?.timezone || null,
  screenTime: screenTimeState(child),
  quietHoursActive: inQuietHours(child),
});

/** Saves the PIN check shared by every guarded parent action. */
async function checkParentPin(req) {
  const parent = await User.findById(req.user._id);
  if (!parent?.parentalPin?.hash) return true;
  return bcrypt.compare(String(req.body?.pin || ""), parent.parentalPin.hash);
}

/** What the child's phone needs to decide whether to lock. */
function childStatus(user, guardian) {
  const screenTime = screenTimeState(user);
  const quietHoursActive = inQuietHours(user);
  const quiet = user.parentalProfile?.restrictions?.quietHours || {};
  return {
    guardianName: guardian
      ? [guardian.firstName, guardian.lastName].filter(Boolean).join(" ") || "Your parent"
      : null,
    quietHoursActive,
    quietHours: quiet,
    screenTime,
    locked: quietHoursActive ? "quiet_hours" : screenTime.limitReached ? "screen_time" : null,
  };
}

/** Loads a child and confirms the caller is their guardian. */
async function loadOwnChild(req, childId) {
  const child = await User.findById(childId);
  if (!child) return { error: { status: 404, message: "Child account not found" } };
  if (String(child.parentalProfile?.guardianId || "") !== String(req.user._id)) {
    return { error: { status: 403, message: "You don't manage this account." } };
  }
  return { child };
}

// ==========================================================
// 👨‍👩‍👧 PARENT DASHBOARD
// ==========================================================

/** GET /api/v1/parental/children — every child this parent manages. */
router.get("/children", protect, async (req, res) => {
  try {
    const children = await User.find({
      "parentalProfile.guardianId": req.user._id,
    }).select(CHILD_SELECT);

    // Reading the dashboard is a natural moment to release anyone who has
    // turned 18 since the parent last looked.
    const live = [];
    for (const child of children) {
      const { graduated } = await graduateIfAdult(child);
      if (!graduated) {
        await refreshMinorFlag(child);
        live.push(child);
      }
    }

    const pending = await ChildInvite.find({
      guardianId: req.user._id,
      consumedAt: null,
    })
      .select("email childAgeAtSetup childDateOfBirth createdAt expiresAt")
      .lean();

    res.json({
      success: true,
      children: live.map(serializeChild),
      pendingInvites: pending,
      hasPin: !!req.user.parentalPin?.hash,
    });
  } catch (err) {
    console.error("[parental/children]", err);
    res.status(500).json({ success: false, message: "Failed to load children" });
  }
});

/**
 * POST /api/v1/parental/children/invite
 * { email, age? , dateOfBirth?, firstName? }
 *
 * Age (or date of birth) is MANDATORY — it's what decides whether the
 * account is a minor at all and when it graduates.
 */
router.post("/children/invite", protect, async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const firstName = String(req.body.firstName || "").trim();
    const { age, dateOfBirth } = req.body;

    if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Enter a valid email address." });
    }
    if (email === String(req.user.email || "").toLowerCase()) {
      return res.status(400).json({ success: false, message: "That's your own email address." });
    }

    let dob = null;
    let ageAtSetup = null;
    if (dateOfBirth) {
      dob = new Date(dateOfBirth);
      if (Number.isNaN(dob.getTime())) {
        return res.status(400).json({ success: false, message: "That date of birth isn't valid." });
      }
      ageAtSetup = ageFromDob(dob);
    } else if (age !== undefined && age !== null && age !== "") {
      ageAtSetup = Number(age);
      if (!Number.isFinite(ageAtSetup) || ageAtSetup < 1 || ageAtSetup > 25) {
        return res.status(400).json({ success: false, message: "Enter the child's age in years." });
      }
    } else {
      return res.status(400).json({
        success: false,
        message: "The child's age (or date of birth) is required to set up parental controls.",
      });
    }

    if (ageAtSetup >= 18) {
      return res.status(400).json({
        success: false,
        message:
          "That age is 18 or over, so the account can't be managed — they can sign up for their own Kokohor account.",
      });
    }

    // An already-managed account can't be claimed by a second guardian.
    const existing = await User.findOne({ email }).select("parentalProfile firstName");
    if (existing && existing.parentalProfile?.guardianId &&
        String(existing.parentalProfile.guardianId) !== String(req.user._id)) {
      return res
        .status(409)
        .json({ success: false, message: "That account is already managed by someone else." });
    }

    const otp = sixDigitOtp();
    const otpHash = await bcrypt.hash(otp, 10);

    // One live invite per (guardian, email).
    await ChildInvite.deleteMany({ guardianId: req.user._id, email, consumedAt: null });
    await ChildInvite.create({
      guardianId: req.user._id,
      email,
      otp: otpHash,
      childDateOfBirth: dob,
      childAgeAtSetup: ageAtSetup,
      firstName,
      expiresAt: new Date(Date.now() + OTP_TTL_MS),
    });

    const parentName =
      [req.user.firstName, req.user.lastName].filter(Boolean).join(" ") || "Your parent";

    await sendEmail({
      to: email,
      subject: "Your Kokohor verification code",
      purpose: "verification",
      text: `${parentName} has invited you to Kokohor. Your verification code is ${otp}. It expires in 15 minutes.`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px">
          <h2 style="color:#92400E;margin:0 0 8px">You've been invited to Kokohor</h2>
          <p style="color:#444;font-size:15px;line-height:22px">
            ${parentName} set up a Kokohor account for you. Enter this code in the app to verify
            your email and finish setting up your profile.
          </p>
          <div style="background:#FFFBEB;border:1px solid #EAB308;border-radius:12px;
                      padding:18px;text-align:center;margin:20px 0">
            <span style="font-size:30px;letter-spacing:8px;font-weight:bold;color:#92400E">${otp}</span>
          </div>
          <p style="color:#777;font-size:13px">This code expires in 15 minutes.</p>
        </div>`,
    }).catch((err) => {
      // Surface mail failures rather than pretending the invite was sent.
      throw new Error(`Couldn't send the verification email: ${err.message}`);
    });

    res.status(201).json({
      success: true,
      message: `We've emailed a verification code to ${email}.`,
      email,
      expiresInMinutes: Math.round(OTP_TTL_MS / 60000),
    });
  } catch (err) {
    console.error("[parental/invite]", err);
    res
      .status(500)
      .json({ success: false, message: err.message || "Failed to send the invite" });
  }
});

/**
 * POST /api/v1/parental/children/verify   { email, otp, password? }
 * Called by the CHILD (unauthenticated) to claim the account.
 */
router.post("/children/verify", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const otp = String(req.body.otp || "").trim();
    if (!email || !otp) {
      return res.status(400).json({ success: false, message: "Email and code are required." });
    }

    const invite = await ChildInvite.findOne({ email, consumedAt: null }).sort({
      createdAt: -1,
    });
    if (!invite) {
      return res
        .status(404)
        .json({ success: false, message: "That code has expired. Ask your parent to resend it." });
    }
    if (invite.expiresAt < new Date()) {
      return res
        .status(410)
        .json({ success: false, message: "That code has expired. Ask your parent to resend it." });
    }
    if (invite.attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({
        success: false,
        message: "Too many incorrect codes. Ask your parent to resend a new one.",
      });
    }

    const match = await bcrypt.compare(otp, invite.otp);
    if (!match) {
      invite.attempts += 1;
      await invite.save();
      return res.status(400).json({
        success: false,
        message: `That code isn't right. ${MAX_OTP_ATTEMPTS - invite.attempts} attempt(s) left.`,
      });
    }

    // Claim an existing account, or create the child's account now.
    let child = await User.findOne({ email });
    if (!child) {
      const password = String(req.body.password || "");
      if (password.length < 6) {
        return res.status(400).json({
          success: false,
          needsPassword: true,
          message: "Choose a password of at least 6 characters.",
        });
      }
      const dob = invite.childDateOfBirth ? new Date(invite.childDateOfBirth) : null;
      const pad = (n) => String(n).padStart(2, "0");
      child = new User({
        firstName: invite.firstName || "",
        lastName: "",
        email,
        password: await bcrypt.hash(password, 10),
        dateOfBirth: dob
          ? `${pad(dob.getUTCDate())}/${pad(dob.getUTCMonth() + 1)}/${dob.getUTCFullYear()}`
          : undefined,
        isVerified: true,
        avatarConfig: randomAvatarConfig(),
        // Set before the first save so the name/phone requirements are relaxed.
        parentalProfile: { guardianId: invite.guardianId },
      });
    }

    child.isVerified = true;
    child.parentalProfile = {
      ...(child.parentalProfile?.toObject?.() || child.parentalProfile || {}),
      guardianId: invite.guardianId,
      childDateOfBirth: invite.childDateOfBirth,
      childAgeAtSetup: invite.childAgeAtSetup,
      isMinor: true,
      graduatedAt: null,
      onboardingComplete: false,
    };
    if (!child.avatarConfig?.style) child.avatarConfig = randomAvatarConfig();
    await child.save();

    await User.updateOne(
      { _id: invite.guardianId },
      { $addToSet: { managedChildren: child._id } }
    );

    invite.consumedAt = new Date();
    await invite.save();

    await logParentalEvent({
      childId: child._id,
      guardianId: invite.guardianId,
      type: "child_onboarded",
      summary: "Verified their email and joined Kokohor.",
      meta: { age: invite.childAgeAtSetup },
    });

    // Signed in immediately so they can finish name + picture.
    const token = generateToken(String(child._id));
    res.json({
      success: true,
      token,
      user: child.toJSON ? child.toJSON() : child,
      message: "Email verified. Finish setting up your profile.",
    });
  } catch (err) {
    console.error("[parental/verify]", err);
    res.status(500).json({ success: false, message: "Verification failed" });
  }
});

/**
 * PATCH /api/v1/parental/children/complete-profile  { firstName, lastName }
 * The child finishes onboarding. Skipping the picture is fine — their
 * randomly assigned avatar is already there to fall back on.
 */
router.patch("/children/complete-profile", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const firstName = String(req.body.firstName || "").trim();
    if (!firstName) {
      return res.status(400).json({ success: false, message: "Your first name is required." });
    }
    user.firstName = firstName;
    if (req.body.lastName !== undefined) user.lastName = String(req.body.lastName || "").trim();
    if (!user.avatarConfig?.style) user.avatarConfig = randomAvatarConfig();
    if (user.parentalProfile) user.parentalProfile.onboardingComplete = true;
    await user.save();

    res.json({ success: true, user: user.toJSON ? user.toJSON() : user });
  } catch (err) {
    console.error("[parental/complete-profile]", err);
    res.status(500).json({ success: false, message: "Couldn't save your profile" });
  }
});

// ==========================================================
// 🔒 PARENTAL PIN
// ==========================================================

router.post("/pin", protect, async (req, res) => {
  try {
    const pin = String(req.body.pin || "");
    if (!/^\d{4,6}$/.test(pin)) {
      return res.status(400).json({ success: false, message: "Choose a 4–6 digit PIN." });
    }
    const user = await User.findById(req.user._id);
    user.parentalPin = { hash: await bcrypt.hash(pin, 10), attempts: 0, lockedUntil: null };
    await user.save();
    res.json({ success: true, message: "Parental PIN saved." });
  } catch (err) {
    console.error("[parental/pin set]", err);
    res.status(500).json({ success: false, message: "Couldn't save the PIN" });
  }
});

router.post("/pin/verify", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user?.parentalPin?.hash) {
      return res.json({ success: true, verified: true, noPin: true });
    }
    if (user.parentalPin.lockedUntil && new Date() < user.parentalPin.lockedUntil) {
      const minutes = Math.ceil((user.parentalPin.lockedUntil - new Date()) / 60000);
      return res.status(429).json({
        success: false,
        message: `Too many wrong attempts. Try again in ${minutes} minute(s).`,
      });
    }

    const match = await bcrypt.compare(String(req.body.pin || ""), user.parentalPin.hash);
    if (!match) {
      user.parentalPin.attempts = (user.parentalPin.attempts || 0) + 1;
      if (user.parentalPin.attempts >= MAX_PIN_ATTEMPTS) {
        user.parentalPin.lockedUntil = new Date(Date.now() + PIN_LOCK_MS);
        user.parentalPin.attempts = 0;
      }
      await user.save();
      return res.status(401).json({ success: false, message: "That PIN isn't right." });
    }

    user.parentalPin.attempts = 0;
    user.parentalPin.lockedUntil = null;
    await user.save();
    res.json({ success: true, verified: true });
  } catch (err) {
    console.error("[parental/pin verify]", err);
    res.status(500).json({ success: false, message: "Couldn't verify the PIN" });
  }
});

// ==========================================================
// ⚙️ RESTRICTIONS
// ==========================================================

/**
 * PATCH /api/v1/parental/children/:childId/restrictions
 * Any subset of the toggles. Requires the PIN when one is set.
 */
router.patch("/children/:childId/restrictions", protect, async (req, res) => {
  try {
    const parent = await User.findById(req.user._id);
    if (parent?.parentalPin?.hash) {
      const ok = await bcrypt.compare(String(req.body.pin || ""), parent.parentalPin.hash);
      if (!ok) {
        return res
          .status(401)
          .json({ success: false, needsPin: true, message: "Enter your parental PIN to change controls." });
      }
    }

    const { child, error } = await loadOwnChild(req, req.params.childId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const r = child.parentalProfile.restrictions || {};
    const body = req.body || {};
    const changed = [];

    for (const key of ["blockStrangerMessages", "blockStrangerCalls", "inviteOnlyGroups"]) {
      if (body[key] !== undefined) {
        r[key] = !!body[key];
        changed.push(`${key}=${r[key]}`);
      }
    }
    if (body.dailyScreenMinutes !== undefined) {
      const minutes = Number(body.dailyScreenMinutes);
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > MINUTES_CAP) {
        return res
          .status(400)
          .json({ success: false, message: "Screen-time limit must be between 0 and 1440 minutes." });
      }
      r.dailyScreenMinutes = Math.round(minutes);
      changed.push(`dailyScreenMinutes=${r.dailyScreenMinutes}`);
    }
    if (body.quietHours !== undefined) {
      const q = body.quietHours || {};
      r.quietHours = r.quietHours || {};
      if (q.enabled !== undefined) r.quietHours.enabled = !!q.enabled;
      for (const key of ["startMinute", "endMinute"]) {
        if (q[key] !== undefined) {
          const value = Number(q[key]);
          if (!Number.isFinite(value) || value < 0 || value >= MINUTES_CAP) {
            return res
              .status(400)
              .json({ success: false, message: "Quiet hours must be a time of day." });
          }
          r.quietHours[key] = Math.round(value);
        }
      }
      changed.push(
        `quietHours=${r.quietHours.enabled ? `${r.quietHours.startMinute}-${r.quietHours.endMinute}` : "off"}`
      );
    }

    child.parentalProfile.restrictions = r;
    child.markModified("parentalProfile.restrictions");
    await child.save();

    await logParentalEvent({
      childId: child._id,
      guardianId: req.user._id,
      type: "controls_changed",
      summary: `Parental controls updated: ${changed.join(", ") || "no change"}`,
      meta: { changed },
    });

    res.json({ success: true, child: serializeChild(child) });
  } catch (err) {
    console.error("[parental/restrictions]", err);
    res.status(500).json({ success: false, message: "Couldn't update controls" });
  }
});

// ==========================================================
// 🤝 TRUSTED CONTACTS
// ==========================================================

router.get("/children/:childId/trusted", protect, async (req, res) => {
  try {
    const { child, error } = await loadOwnChild(req, req.params.childId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });
    const contacts = await User.find({
      _id: { $in: child.parentalProfile.trustedContacts || [] },
    })
      .select("firstName lastName email profilePicture avatarConfig")
      .lean();
    res.json({ success: true, trustedContacts: contacts });
  } catch (err) {
    console.error("[parental/trusted list]", err);
    res.status(500).json({ success: false, message: "Couldn't load trusted contacts" });
  }
});

router.post("/children/:childId/trusted", protect, async (req, res) => {
  try {
    const { child, error } = await loadOwnChild(req, req.params.childId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const contactId = String(req.body.userId || "");
    const contact = await User.findById(contactId).select("firstName lastName");
    if (!contact) return res.status(404).json({ success: false, message: "That user doesn't exist." });

    const list = child.parentalProfile.trustedContacts || [];
    if (!list.some((id) => String(id) === contactId)) list.push(contact._id);
    child.parentalProfile.trustedContacts = list;
    child.markModified("parentalProfile.trustedContacts");
    await child.save();

    await logParentalEvent({
      childId: child._id,
      guardianId: req.user._id,
      type: "trusted_contact_added",
      summary: `Added ${[contact.firstName, contact.lastName].filter(Boolean).join(" ")} as a trusted contact.`,
      counterpartId: contact._id,
    });

    res.json({ success: true, child: serializeChild(child) });
  } catch (err) {
    console.error("[parental/trusted add]", err);
    res.status(500).json({ success: false, message: "Couldn't add trusted contact" });
  }
});

router.delete("/children/:childId/trusted/:userId", protect, async (req, res) => {
  try {
    const { child, error } = await loadOwnChild(req, req.params.childId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    child.parentalProfile.trustedContacts = (child.parentalProfile.trustedContacts || []).filter(
      (id) => String(id) !== String(req.params.userId)
    );
    child.markModified("parentalProfile.trustedContacts");
    await child.save();

    await logParentalEvent({
      childId: child._id,
      guardianId: req.user._id,
      type: "trusted_contact_removed",
      summary: "Removed a trusted contact.",
      counterpartId: req.params.userId,
    });

    res.json({ success: true, child: serializeChild(child) });
  } catch (err) {
    console.error("[parental/trusted remove]", err);
    res.status(500).json({ success: false, message: "Couldn't remove trusted contact" });
  }
});

// ==========================================================
// 📜 ACTIVITY / AUDIT LOG
// ==========================================================

router.get("/children/:childId/activity", protect, async (req, res) => {
  try {
    const { child, error } = await loadOwnChild(req, req.params.childId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const events = await ParentalAuditLog.find({ childId: child._id })
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate("counterpartId", "firstName lastName profilePicture avatarConfig")
      .lean();

    res.json({ success: true, events });
  } catch (err) {
    console.error("[parental/activity]", err);
    res.status(500).json({ success: false, message: "Couldn't load activity" });
  }
});

// ==========================================================
// 👁️ VIEW-ONLY MODE
// ==========================================================

/**
 * POST /api/v1/parental/children/:childId/view-only  { pin }
 *
 * Mints a short-lived token for the CHILD account carrying viewOnly: true.
 * middlewares/kokohor/viewOnly.js refuses every write made with it, so the
 * parent genuinely cannot act as the child.
 */
router.post("/children/:childId/view-only", protect, async (req, res) => {
  try {
    const parent = await User.findById(req.user._id);
    if (parent?.parentalPin?.hash) {
      const ok = await bcrypt.compare(String(req.body.pin || ""), parent.parentalPin.hash);
      if (!ok) {
        return res
          .status(401)
          .json({ success: false, needsPin: true, message: "Enter your parental PIN to continue." });
      }
    }

    const { child, error } = await loadOwnChild(req, req.params.childId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const token = generateToken(
      String(child._id),
      { viewOnly: true, actingParent: String(req.user._id) },
      "2h"
    );

    await logParentalEvent({
      childId: child._id,
      guardianId: req.user._id,
      type: "view_only_session",
      summary: "Parent opened the account in view-only mode.",
    });

    res.json({
      success: true,
      token,
      viewOnly: true,
      child: serializeChild(child),
      message: "View-only session started. You can look, but not send or change anything.",
    });
  } catch (err) {
    console.error("[parental/view-only]", err);
    res.status(500).json({ success: false, message: "Couldn't start view-only mode" });
  }
});

/**
 * POST /api/v1/parental/view-only/exit
 * Allowed through the view-only block so a parent can always get back out.
 * The client then restores the parent's own saved session.
 */
router.post("/view-only/exit", protect, async (req, res) => {
  res.json({
    success: true,
    actingParent: req.actingParent || null,
    message: "View-only session ended.",
  });
});

/** GET /api/v1/parental/me?tz=Africa/Lagos — what restrictions apply to the caller. */
router.get("/me", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const { graduated, age } = await graduateIfAdult(user);
    if (!graduated) await refreshMinorFlag(user);

    const managed = isManagedChild(user);
    // Remember the child's zone so quiet hours follow their clock. A parent
    // peeking in view-only mode must not overwrite it with their own.
    const tz = String(req.query.tz || "");
    if (managed && !req.viewOnly && isValidTimeZone(tz) && user.parentalProfile.timezone !== tz) {
      user.parentalProfile.timezone = tz;
      await user.save().catch(() => {});
    }
    const guardian = managed
      ? await User.findById(user.parentalProfile.guardianId).select("firstName lastName").lean()
      : null;

    res.json({
      ...(managed ? childStatus(user, guardian) : {}),
      success: true,
      isManagedChild: isManagedChild(user),
      justGraduated: graduated,
      age: age ?? currentChildAge(user),
      guardianId: user.parentalProfile?.guardianId || null,
      restrictions: user.parentalProfile?.restrictions || null,
      onboardingComplete: !!user.parentalProfile?.onboardingComplete,
      viewOnly: !!req.viewOnly,
    });
  } catch (err) {
    console.error("[parental/me]", err);
    res.status(500).json({ success: false, message: "Couldn't load parental status" });
  }
});

/**
 * POST /api/v1/parental/me/usage  { seconds }
 * The child's phone reports time spent in the app about once a minute.
 * View-only sessions can't reach this (it's a write), so a parent looking
 * around never uses up the child's time.
 */
router.post("/me/usage", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    if (!isManagedChild(user)) return res.json({ success: true, managed: false });

    const before = screenTimeState(user);
    const fresh = await recordScreenTime(user, req.body?.seconds);
    const after = screenTimeState(fresh);
    if (!before.limitReached && after.limitReached) {
      await logParentalEvent({
        childId: user._id,
        guardianId: user.parentalProfile.guardianId,
        type: "screen_time_reached",
        summary: `Reached today's ${after.limitMinutes}-minute screen-time limit.`,
        meta: { limitMinutes: after.limitMinutes },
      });
    }
    const guardian = await User.findById(user.parentalProfile.guardianId)
      .select("firstName lastName")
      .lean();
    res.json({ success: true, ...childStatus(fresh, guardian) });
  } catch (err) {
    console.error("[parental/usage]", err);
    res.status(500).json({ success: false, message: "Couldn't record screen time" });
  }
});

// ==========================================================
// ✉️ PENDING INVITES
// ==========================================================

/** POST /api/v1/parental/invites/:id/resend — a fresh code, same details. */
router.post("/invites/:id/resend", protect, async (req, res) => {
  try {
    const invite = await ChildInvite.findOne({
      _id: req.params.id,
      guardianId: req.user._id,
      consumedAt: null,
    });
    if (!invite) {
      return res.status(404).json({
        success: false,
        message: "That invite has expired. Add the child again to send a new code.",
      });
    }
    const otp = sixDigitOtp();
    invite.otp = await bcrypt.hash(otp, 10);
    invite.attempts = 0;
    invite.expiresAt = new Date(Date.now() + OTP_TTL_MS);
    await invite.save();

    const parentName =
      [req.user.firstName, req.user.lastName].filter(Boolean).join(" ") || "Your parent";
    await sendEmail({
      to: invite.email,
      subject: "Your new Kokohor verification code",
      purpose: "verification",
      text: `${parentName} sent you a new Kokohor code: ${otp}. It expires in 15 minutes.`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px">
          <h2 style="color:#92400E;margin:0 0 8px">Your new Kokohor code</h2>
          <p style="color:#444;font-size:15px;line-height:22px">
            ${parentName} sent you a new code. In the Kokohor app, tap
            "Invited by a parent? Use your invite code" and enter it.
          </p>
          <div style="background:#FFFBEB;border:1px solid #EAB308;border-radius:12px;
                      padding:18px;text-align:center;margin:20px 0">
            <span style="font-size:30px;letter-spacing:8px;font-weight:bold;color:#92400E">${otp}</span>
          </div>
          <p style="color:#777;font-size:13px">This code expires in 15 minutes.</p>
        </div>`,
    });

    res.json({ success: true, message: `New code sent to ${invite.email}.` });
  } catch (err) {
    console.error("[parental/invite resend]", err);
    res.status(500).json({ success: false, message: "Couldn't resend the code" });
  }
});

/** DELETE /api/v1/parental/invites/:id — cancel an invite that hasn't been used. */
router.delete("/invites/:id", protect, async (req, res) => {
  try {
    const result = await ChildInvite.deleteOne({
      _id: req.params.id,
      guardianId: req.user._id,
      consumedAt: null,
    });
    if (!result.deletedCount) {
      return res.status(404).json({ success: false, message: "That invite no longer exists." });
    }
    res.json({ success: true, message: "Invite cancelled." });
  } catch (err) {
    console.error("[parental/invite cancel]", err);
    res.status(500).json({ success: false, message: "Couldn't cancel the invite" });
  }
});

/**
 * POST /api/v1/parental/children/:childId/release  { pin }
 * The parent stops managing the account: every restriction is lifted and the
 * account becomes independent, exactly as it would at 18. PIN-gated.
 */
router.post("/children/:childId/release", protect, async (req, res) => {
  try {
    if (!(await checkParentPin(req))) {
      return res
        .status(401)
        .json({ success: false, needsPin: true, message: "Enter your parental PIN to continue." });
    }
    const { child, error } = await loadOwnChild(req, req.params.childId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const guardianId = child.parentalProfile.guardianId;
    child.parentalProfile.guardianId = null;
    child.parentalProfile.isMinor = false;
    child.parentalProfile.graduatedAt = new Date();
    child.parentalProfile.restrictions = {
      blockStrangerMessages: false,
      blockStrangerCalls: false,
      inviteOnlyGroups: false,
      quietHours: { enabled: false, startMinute: 21 * 60, endMinute: 7 * 60 },
      dailyScreenMinutes: 0,
    };
    child.markModified("parentalProfile");
    await child.save();
    await User.updateOne({ _id: guardianId }, { $pull: { managedChildren: child._id } });

    await logParentalEvent({
      childId: child._id,
      guardianId,
      type: "released_by_parent",
      summary: "Parent turned off parental controls; the account is now independent.",
    });
    try {
      const { sendPushNotificationToUser } = require("../../utils/notifyUser");
      sendPushNotificationToUser(String(child._id), {
        title: "Parental controls turned off",
        body: "Your parent has turned off parental controls on your account.",
        data: { type: "parental_released" },
      }).catch(() => {});
    } catch {}

    res.json({ success: true, message: "Parental controls turned off for this account." });
  } catch (err) {
    console.error("[parental/release]", err);
    res.status(500).json({ success: false, message: "Couldn't turn off parental controls" });
  }
});

module.exports = router;
