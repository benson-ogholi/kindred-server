const Notification = require("../../models/kokohor/Notification");
const User = require("../../models/kokohor/User");
const Family = require("../../models/kokohor/Family");
const { sendPushNotificationToUser } = require("../notifyUser");

/**
 * One place that both LOGS a notification and SENDS the push.
 *
 * Why a single dispatcher rather than each caller doing both: the two were
 * previously independent, so a caller could log without pushing (or the
 * reverse), and nothing enforced that the push payload carried the same
 * deep-link target as the stored row. Here they are built from one object.
 *
 * DEDUPE. Every notification carries a `dedupeKey` of the form
 * `<event>:<subjectId>`, unique per recipient via a partial index on the
 * collection. Insert is attempted first; a duplicate-key error means this
 * person has already been told about this exact event, and we return
 * without pushing. That is what stops someone who is BOTH the post author
 * AND a thread participant from being notified twice for one comment —
 * the guard is in the database, not in each call site's reasoning.
 */

const DUPLICATE_KEY = 11000;

/**
 * Logs + pushes once. Returns "sent", "duplicate" or "skipped".
 *
 * @param {object} o
 * @param {string} o.recipientId   who to notify
 * @param {string} o.actorId       who caused it (never notified about self)
 * @param {string} o.type          Notification type enum value
 * @param {string} o.title
 * @param {string} o.message
 * @param {string} o.dedupeKey     unique per recipient per event
 * @param {object} o.target        { postId, commentId, familyId, meetingId }
 * @param {string} [o.pushType]    client-side routing hint
 */
async function notifyOnce({
  recipientId,
  actorId,
  type,
  title,
  message,
  dedupeKey,
  target = {},
  familyId = null,
  relatedId = null,
  pushType,
  /** Key under notificationPreferences that must not be false. */
  preferenceKey = null,
}) {
  try {
    if (!recipientId) return "skipped";
    // Never notify someone about their own action.
    if (actorId && String(actorId) === String(recipientId)) return "skipped";

    let doc;
    try {
      doc = await Notification.create({
        recipient: recipientId,
        familyId: familyId || target.familyId || null,
        type,
        title,
        message,
        relatedId: relatedId || target.postId || target.meetingId || null,
        dedupeKey: dedupeKey || null,
        target: {
          postId: target.postId || null,
          commentId: target.commentId ? String(target.commentId) : null,
          familyId: target.familyId || null,
          meetingId: target.meetingId || null,
          roomId: target.roomId || null,
        },
      });
    } catch (err) {
      if (err?.code === DUPLICATE_KEY) {
        // Already told them about this exact event. Not an error.
        return "duplicate";
      }
      throw err;
    }

    // The row is always logged — the notifications centre should show
    // everything. Only the PUSH respects the user's preferences, so
    // silencing a category doesn't erase its history.
    const prefs = await User.findById(recipientId).select(
      "notificationPreferences"
    );
    const pushOn = prefs?.notificationPreferences?.push?.enabled !== false;
    const typeOn =
      !preferenceKey ||
      prefs?.notificationPreferences?.[preferenceKey] !== false;
    if (!pushOn || !typeOn) return "logged";

    // The push carries the SAME target, so a tap lands in the same place
    // whether it is opened from the banner or from the notifications list.
    await sendPushNotificationToUser(recipientId, {
      title,
      body: message,
      data: {
        type: pushType || type,
        notificationId: String(doc._id),
        postId: target.postId ? String(target.postId) : undefined,
        commentId: target.commentId ? String(target.commentId) : undefined,
        familyId: target.familyId ? String(target.familyId) : undefined,
        meetingId: target.meetingId ? String(target.meetingId) : undefined,
        roomId: target.roomId || undefined,
      },
    });

    return "sent";
  } catch (err) {
    // Notifications must never break the action that triggered them.
    console.error("[notifyEvents] failed:", err?.message || err);
    return "skipped";
  }
}

/** Display name for a user id, used in notification copy. */
async function displayName(userId) {
  try {
    const u = await User.findById(userId).select("firstName lastName");
    if (!u) return "Someone";
    return [u.firstName, u.lastName].filter(Boolean).join(" ") || "Someone";
  } catch {
    return "Someone";
  }
}

function excerpt(text, max = 90) {
  const t = String(text || "").trim().replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Someone commented on a post.
 *
 * Notifies the post author AND everyone who previously commented on it.
 * The recipient set is deduplicated BEFORE sending, and the dedupe key is
 * keyed on the comment id, so:
 *   - the author who also commented earlier gets exactly one notification,
 *   - the commenter never notifies themselves,
 *   - a retry (double-tap, socket replay) inserts nothing new.
 */
async function notifyPostComment({ content, comment, actorId }) {
  const results = { author: null, participants: 0, duplicates: 0 };
  try {
    const commentId = String(comment?._id || comment?.id || "");
    if (!commentId) return results;

    const actor = String(actorId);
    const name = await displayName(actorId);
    const body = excerpt(comment?.text);
    const postId = content._id;
    const familyId = content.family || null;

    // Author first — their copy says "your post".
    const authorId = String(content.author?._id || content.author || "");
    if (authorId && authorId !== actor) {
      results.author = await notifyOnce({
        recipientId: authorId,
        actorId,
        type: "POST_COMMENT",
        title: `${name} commented on your post`,
        message: body,
        dedupeKey: `comment:${commentId}`,
        target: { postId, commentId, familyId },
        familyId,
        preferenceKey: "postComments",
        pushType: "post_comment",
      });
    }

    // Everyone else who has commented on this post.
    const participants = new Set(
      (content.comments || [])
        .map((c) => String(c.author?._id || c.author || ""))
        .filter(Boolean)
    );
    participants.delete(actor);
    participants.delete(authorId); // already handled, and the key would clash

    for (const uid of participants) {
      const outcome = await notifyOnce({
        recipientId: uid,
        actorId,
        type: "THREAD_COMMENT",
        title: `${name} also commented on a post you're in`,
        message: body,
        // Same key as the author's: one comment, one notification per
        // person, whichever reason they qualified under.
        dedupeKey: `comment:${commentId}`,
        target: { postId, commentId, familyId },
        familyId,
        preferenceKey: "postComments",
        pushType: "thread_comment",
      });
      if (outcome === "sent") results.participants += 1;
      else if (outcome === "duplicate") results.duplicates += 1;
    }

    console.log(
      `🔔 [notify] comment ${commentId}: author=${results.author || "n/a"}, ` +
        `${results.participants} participant(s), ${results.duplicates} duplicate(s)`
    );
  } catch (err) {
    console.error("[notifyEvents.postComment]", err?.message || err);
  }
  return results;
}

/**
 * A message was sent to a family.
 *
 * Respects membership, excludes the sender, and honours each member's mute
 * setting for that family.
 */
async function notifyFamilyMessage({ familyId, messageId, actorId, text }) {
  try {
    if (!familyId || !messageId) return { sent: 0 };

    const family = await Family.findById(familyId).select("familyName members");
    if (!family) return { sent: 0 };

    const actor = String(actorId);
    const name = await displayName(actorId);
    const body = excerpt(text);

    const recipients = (family.members || [])
      .map(String)
      .filter((id) => id !== actor);
    if (!recipients.length) return { sent: 0 };

    // Mute preferences, read in one query rather than per member.
    const users = await User.find({ _id: { $in: recipients } }).select(
      "_id mutedFamilies notificationPreferences isBot"
    );

    let sent = 0;
    for (const u of users) {
      if (u.isBot) continue; // bots have no devices
      // Per-family mute. The global familyMessages preference is applied
      // inside notifyOnce, so it isn't duplicated here.
      const muted = (u.mutedFamilies || []).some(
        (f) => String(f) === String(familyId)
      );
      if (muted) continue;

      const outcome = await notifyOnce({
        recipientId: u._id,
        actorId,
        type: "FAMILY_MESSAGE",
        title: `${name} in ${family.familyName || "your family"}`,
        message: body,
        dedupeKey: `fammsg:${messageId}`,
        target: { familyId, postId: null },
        familyId,
        preferenceKey: "familyMessages",
        pushType: "family_message",
      });
      if (outcome === "sent") sent += 1;
    }
    console.log(`🔔 [notify] family message ${messageId}: ${sent} recipient(s)`);
    return { sent };
  } catch (err) {
    console.error("[notifyEvents.familyMessage]", err?.message || err);
    return { sent: 0 };
  }
}

module.exports = {
  notifyOnce,
  notifyPostComment,
  notifyFamilyMessage,
  displayName,
  excerpt,
};
