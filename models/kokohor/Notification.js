const mongoose = require("mongoose");

const notificationSchema = new mongoose.Schema(
  {
    recipient: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    familyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Family",
    },
    type: {
      type: String,
      required: true,
      enum: [
        "NEW_SUGGESTION",
        "NEW_TASK",
        "NEW_DONATION",
        "MEMBER_JOINED",
        "INVITATION_RECEIVED",
        "POLL_CREATED",
        "REPORT_SUBMITTED",
        "NEWS_UPDATE",
        "FAMILY_UPDATE",
        "FAMILY_JOIN_ACCEPTED",
        "DONATION_CREATED", // Updated from NEW_DONATION
        "DONATION_UPDATED", // Added for edits
        "DONATION_DELETED", // Added for removals
        "FAMILY_JOIN_REQUEST",
        "FAMILY_JOIN_DECLINED",
        "REPORT_COMMENT",
        "FAMILY_INVITE",
        "FAMILY_NAME_UPDATED",

        "CONTRIBUTION_SUBMITTED", // When a user uploads a receipt
        "PAYMENT_APPROVED", // When admin accepts
        "PAYMENT_REJECTED", // When admin declines
        "SAFETY_NET_RELEASED",
        "GROUP_CALL_MISSED",
        "MENTION", // @mentioned in a post or comment
        "POST_COMMENT", // someone commented on my post
        "THREAD_COMMENT", // someone commented on a thread I'm in
        "FAMILY_MESSAGE", // a message was sent to a family I belong to
        "MEETING_SCHEDULED",
        "MEETING_REMINDER",
      ],
    },
    title: {
      type: String,
      required: true,
    },
    message: {
      type: String,
      required: true,
    },
    relatedId: {
      type: mongoose.Schema.Types.ObjectId,
    },

    /**
     * Where tapping this notification should go. Mirrored into the push
     * payload so a tap opens the same place whether it arrived as a push
     * or was read later from the notifications centre.
     */
    target: {
      postId: { type: mongoose.Schema.Types.ObjectId, default: null },
      commentId: { type: String, default: null },
      familyId: { type: mongoose.Schema.Types.ObjectId, default: null },
      meetingId: { type: mongoose.Schema.Types.ObjectId, default: null },
      roomId: { type: String, default: null },
    },

    /**
     * Idempotency key: one row per (recipient, event). A unique partial
     * index makes a duplicate insert fail at the database rather than
     * relying on every caller to check first — which is what stops a user
     * who is BOTH the post author and a thread participant from being
     * notified twice for one comment.
     */
    dedupeKey: {
      type: String,
      default: null,
    },
    isRead: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

// One notification per recipient per event. Partial so the vast majority
// of rows (which have no dedupe key) are unaffected.
notificationSchema.index(
  { recipient: 1, dedupeKey: 1 },
  { unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } }
);
notificationSchema.index({ recipient: 1, createdAt: -1 });

module.exports = mongoose.model("Notification", notificationSchema);
