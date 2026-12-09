const mongoose = require("mongoose");

/**
 * Audit trail a parent can review: blocked stranger attempts, group invites,
 * recent chats/calls, quiet-hour blocks, control changes and graduation.
 *
 * Written by utils/kokohor/parental.js (logParentalEvent) from the same code
 * paths that do the blocking, so the log reflects what was actually enforced
 * rather than what the UI thinks the settings are.
 */
const EVENT_TYPES = [
  "stranger_message_blocked",
  "stranger_call_blocked",
  "quiet_hours_blocked",
  "group_invite_blocked",
  "group_invite_received",
  "chat_started",
  "call_made",
  "call_received",
  "controls_changed",
  "trusted_contact_added",
  "trusted_contact_removed",
  "view_only_session",
  "graduated_to_adult",
  "child_onboarded",
  "screen_time_reached",
  "released_by_parent",
];

const ParentalAuditLogSchema = new mongoose.Schema(
  {
    childId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    guardianId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    type: { type: String, enum: EVENT_TYPES, required: true },
    /** Short human-readable line shown in the parent's activity list. */
    summary: { type: String, default: "" },
    /** The other party involved, when there is one. */
    counterpartId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    counterpartName: { type: String, default: "" },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

// The parent's view is "newest first for this child".
ParentalAuditLogSchema.index({ childId: 1, createdAt: -1 });

module.exports = {
  EVENT_TYPES,
  ParentalAuditLog:
    mongoose.models.ParentalAuditLog ||
    mongoose.model("ParentalAuditLog", ParentalAuditLogSchema),
};
