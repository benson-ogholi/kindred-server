const User = require("../../models/kokohor/User");
const { ParentalAuditLog } = require("../../models/kokohor/ParentalAuditLog");

/**
 * Parental-control enforcement helpers.
 *
 * Everything that *decides* whether a child may message, be called, or join a
 * group lives here, so the socket handlers, call setup and family-join routes
 * all apply identical rules. Anything the UI does on top is convenience.
 */

const MINUTES_PER_DAY = 24 * 60;

/** Age in whole years from a date of birth, or null if there isn't one. */
function ageFromDob(dob) {
  if (!dob) return null;
  const birth = new Date(dob);
  if (Number.isNaN(birth.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - birth.getFullYear();
  const monthDiff = now.getMonth() - birth.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < birth.getDate())) {
    age -= 1;
  }
  return age;
}

/**
 * Best available age for a managed child.
 * Prefers date of birth (stays accurate as time passes); falls back to the
 * age the parent typed plus the years elapsed since setup, so a child
 * onboarded at 17 still graduates about a year later even with no DOB.
 */
function currentChildAge(user) {
  const profile = user?.parentalProfile;
  if (!profile) return null;

  const fromDob = ageFromDob(profile.childDateOfBirth);
  if (fromDob !== null) return fromDob;

  if (typeof profile.childAgeAtSetup === "number") {
    const setupAt = user.createdAt ? new Date(user.createdAt) : null;
    const anchor = profile.updatedAt || setupAt;
    if (!anchor) return profile.childAgeAtSetup;
    const years = Math.floor(
      (Date.now() - new Date(anchor).getTime()) / (365.25 * 24 * 60 * 60 * 1000)
    );
    return profile.childAgeAtSetup + Math.max(0, years);
  }
  return null;
}

function isManagedChild(user) {
  return !!user?.parentalProfile?.guardianId && !user?.parentalProfile?.graduatedAt;
}

async function logParentalEvent(entry) {
  try {
    await ParentalAuditLog.create(entry);
  } catch (err) {
    // The log must never break the action it is describing.
    console.error("[parental/log] failed:", err.message);
  }
}

/**
 * 18+ AUTOMATIC GRADUATION.
 *
 * Once a managed child is 18 (or older), their account becomes an
 * independent individual account: the guardian link is cut, every
 * restriction is cleared, and both sides are notified. Idempotent — safe to
 * call on every login and controls read.
 *
 * Returns { graduated: true, age } when it actually transitioned.
 */
async function graduateIfAdult(user) {
  if (!isManagedChild(user)) return { graduated: false };

  const age = currentChildAge(user);
  if (age === null || age < 18) return { graduated: false, age };

  const guardianId = user.parentalProfile.guardianId;

  user.parentalProfile.graduatedAt = new Date();
  user.parentalProfile.guardianId = null;
  user.parentalProfile.isMinor = false;
  user.parentalProfile.restrictions = {
    blockStrangerMessages: false,
    blockStrangerCalls: false,
    inviteOnlyGroups: false,
    quietHours: { enabled: false, startMinute: 21 * 60, endMinute: 7 * 60 },
    dailyScreenMinutes: 0,
  };
  await user.save();

  // Detach from the parent's side too.
  if (guardianId) {
    await User.updateOne(
      { _id: guardianId },
      { $pull: { managedChildren: user._id } }
    ).catch((e) => console.error("[parental/graduate] detach failed:", e.message));
  }

  await logParentalEvent({
    childId: user._id,
    guardianId,
    type: "graduated_to_adult",
    summary: `Turned ${age} — parental controls removed and the account is now independent.`,
    meta: { age },
  });

  // Notify both sides. Required so neither is surprised by the change.
  try {
    const { sendPushNotificationToUser } = require("../notifyUser");
    const name = [user.firstName, user.lastName].filter(Boolean).join(" ") || "Your child";
    sendPushNotificationToUser(String(user._id), {
      title: "Your account is now your own",
      body: "You're 18 — parental controls have been removed and you now have full access.",
      data: { type: "parental_graduated" },
    }).catch(() => {});
    if (guardianId) {
      sendPushNotificationToUser(String(guardianId), {
        title: "Parental controls ended",
        body: `${name} has turned 18, so their account is now independent.`,
        data: { type: "parental_graduated_parent" },
      }).catch(() => {});
    }
  } catch (err) {
    console.error("[parental/graduate] notify skipped:", err.message);
  }

  return { graduated: true, age };
}

/** Keeps the stored isMinor flag honest without forcing a graduation write. */
async function refreshMinorFlag(user) {
  if (!user?.parentalProfile) return;
  const age = currentChildAge(user);
  const shouldBeMinor = isManagedChild(user) && age !== null && age < 18;
  if (user.parentalProfile.isMinor !== shouldBeMinor) {
    user.parentalProfile.isMinor = shouldBeMinor;
    await user.save().catch(() => {});
  }
}

/**
 * "Stranger" = someone the child has no established relationship with:
 * not their guardian, not a trusted contact, and not in any family with
 * them. Family membership is what makes someone known in this app.
 */
async function isStrangerToChild(childUser, otherUserId) {
  const otherId = String(otherUserId || "");
  if (!otherId) return true;

  const profile = childUser?.parentalProfile || {};
  if (String(profile.guardianId || "") === otherId) return false;
  if ((profile.trustedContacts || []).some((id) => String(id) === otherId)) return false;

  // Shared family => known.
  try {
    const Family = require("../../models/kokohor/Family");
    const shared = await Family.exists({
      members: { $all: [childUser._id, otherId] },
    });
    if (shared) return false;
  } catch (err) {
    // If we can't prove they're known, treat as a stranger: failing closed is
    // the safe direction for a child-safety check.
    console.error("[parental/isStranger] family lookup failed:", err.message);
  }
  return true;
}

/** True when `minuteOfDay` falls inside the (possibly midnight-wrapping) window. */
function withinQuietWindow(minuteOfDay, startMinute, endMinute) {
  const start = ((startMinute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const end = ((endMinute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  if (start === end) return false; // zero-length window = disabled
  if (start < end) return minuteOfDay >= start && minuteOfDay < end;
  // Wraps past midnight, e.g. 21:00 → 07:00
  return minuteOfDay >= start || minuteOfDay < end;
}

/** True for a time zone name this runtime understands. */
function isValidTimeZone(tz) {
  if (!tz || typeof tz !== "string" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * The child's local day ("YYYY-MM-DD") and minute of the day.
 * Uses the zone their phone reported; before it has reported one, the
 * server's own clock (the previous behaviour).
 */
function localClock(user, now = new Date()) {
  const tz = user?.parentalProfile?.timezone;
  if (isValidTimeZone(tz)) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(now)
        .map((p) => [p.type, p.value])
    );
    return {
      day: `${parts.year}-${parts.month}-${parts.day}`,
      minuteOfDay: (Number(parts.hour) % 24) * 60 + Number(parts.minute),
    };
  }
  const pad = (n) => String(n).padStart(2, "0");
  return {
    day: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    minuteOfDay: now.getHours() * 60 + now.getMinutes(),
  };
}

function inQuietHours(childUser, now = new Date()) {
  const quiet = childUser?.parentalProfile?.restrictions?.quietHours;
  if (!quiet?.enabled) return false;
  const { minuteOfDay } = localClock(childUser, now);
  return withinQuietWindow(minuteOfDay, quiet.startMinute, quiet.endMinute);
}

/** Today's screen-time budget for a managed child. */
function screenTimeState(user, now = new Date()) {
  const limitMinutes = Number(user?.parentalProfile?.restrictions?.dailyScreenMinutes) || 0;
  const { day } = localClock(user, now);
  const usage = user?.parentalProfile?.usage || {};
  const usedSeconds = usage.day === day ? Number(usage.seconds) || 0 : 0;
  const usedMinutes = Math.floor(usedSeconds / 60);
  return {
    day,
    limitMinutes,
    usedMinutes,
    remainingMinutes: limitMinutes > 0 ? Math.max(0, limitMinutes - usedMinutes) : null,
    limitReached: limitMinutes > 0 && usedSeconds >= limitMinutes * 60,
  };
}

/**
 * Adds foreground time reported by the child's phone (at most 5 minutes a
 * report, so a bad clock can't burn the whole day) and resets at local
 * midnight. Atomic, so two devices reporting together both count.
 */
async function recordScreenTime(user, seconds, now = new Date()) {
  const add = Math.max(0, Math.min(300, Math.round(Number(seconds) || 0)));
  const { day } = localClock(user, now);
  const sameDay = user?.parentalProfile?.usage?.day === day;
  const update = sameDay
    ? { $inc: { "parentalProfile.usage.seconds": add } }
    : { $set: { "parentalProfile.usage.day": day, "parentalProfile.usage.seconds": add } };
  const fresh = await User.findOneAndUpdate({ _id: user._id }, update, { new: true });
  return fresh || user;
}

/**
 * Single gate used by both messaging and calling.
 *
 * `kind` is "message" | "call". Returns
 *   { allowed: true }
 *   { allowed: false, reason, message }
 * and writes the audit entry itself so every block is recorded exactly once.
 */
async function checkChildCommunication(childUser, otherUserId, kind) {
  if (!isManagedChild(childUser)) return { allowed: true };

  // A child who has since turned 18 is released before any rule applies.
  const graduation = await graduateIfAdult(childUser);
  if (graduation.graduated) return { allowed: true };

  const restrictions = childUser.parentalProfile.restrictions || {};
  const guardianId = childUser.parentalProfile.guardianId;

  if (inQuietHours(childUser)) {
    await logParentalEvent({
      childId: childUser._id,
      guardianId,
      type: "quiet_hours_blocked",
      summary: `A ${kind} was blocked during quiet hours.`,
      counterpartId: otherUserId || null,
      meta: { kind },
    });
    return {
      allowed: false,
      reason: "quiet_hours",
      message: "This is quiet hours — messages and calls are paused right now.",
    };
  }

  const blocksThis =
    kind === "call" ? restrictions.blockStrangerCalls : restrictions.blockStrangerMessages;
  if (!blocksThis) return { allowed: true };

  const stranger = await isStrangerToChild(childUser, otherUserId);
  if (!stranger) return { allowed: true };

  await logParentalEvent({
    childId: childUser._id,
    guardianId,
    type: kind === "call" ? "stranger_call_blocked" : "stranger_message_blocked",
    summary:
      kind === "call"
        ? "Blocked a call from someone outside the family circle."
        : "Blocked a message from someone outside the family circle.",
    counterpartId: otherUserId || null,
    meta: { kind },
  });

  return {
    allowed: false,
    reason: "stranger",
    message:
      kind === "call"
        ? "Calls from people outside your family circle are turned off on this account."
        : "Messages from people outside your family circle are turned off on this account.",
  };
}

/** Invite-only groups: a child can't self-join a family they weren't invited to. */
async function canChildJoinGroup(childUser, { invited = false } = {}) {
  if (!isManagedChild(childUser)) return { allowed: true };
  const graduation = await graduateIfAdult(childUser);
  if (graduation.graduated) return { allowed: true };

  if (!childUser.parentalProfile.restrictions?.inviteOnlyGroups) return { allowed: true };
  if (invited) return { allowed: true };

  await logParentalEvent({
    childId: childUser._id,
    guardianId: childUser.parentalProfile.guardianId,
    type: "group_invite_blocked",
    summary: "Blocked joining a group without an invite.",
  });
  return {
    allowed: false,
    reason: "invite_only",
    message: "This account can only join groups it's been invited to.",
  };
}

module.exports = {
  ageFromDob,
  currentChildAge,
  isManagedChild,
  graduateIfAdult,
  refreshMinorFlag,
  isStrangerToChild,
  inQuietHours,
  withinQuietWindow,
  isValidTimeZone,
  localClock,
  screenTimeState,
  recordScreenTime,
  checkChildCommunication,
  canChildJoinGroup,
  logParentalEvent,
};
