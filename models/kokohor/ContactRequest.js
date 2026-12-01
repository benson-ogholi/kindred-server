const mongoose = require("mongoose");

/**
 * Gates first-contact messaging and calling between two users.
 *
 * One doc per direct-chat pair (keyed by the same canonical `roomUuid` the
 * app already uses for 1-1 chat/call rooms — sorted user ids joined by
 * "_", see src/utils/directCall.ts's directChatRoomId on the client).
 *
 * status:
 *  - "pending"  initiator reached out first; receiver hasn't responded yet
 *  - "approved" receiver replied/approved (or this is a legacy room that
 *               already had messages before this feature existed)
 *  - "declined" receiver explicitly declined; a fresh attempt from the
 *               original initiator reopens it as "pending" again
 */
const ContactRequestSchema = new mongoose.Schema(
  {
    roomUuid: { type: String, required: true, unique: true, index: true },
    userIds: {
      type: [String],
      required: true,
      validate: (v) => Array.isArray(v) && v.length === 2,
    },
    initiatorId: { type: String, required: true, index: true },
    status: {
      type: String,
      enum: ["pending", "approved", "declined"],
      default: "pending",
      index: true,
    },
    // What kind of contact opened/last touched this request.
    kind: { type: String, enum: ["message", "call"], default: "message" },
    lastPreview: { type: String, default: "" },
    lastCallType: { type: String, enum: ["audio", "video"] },
    respondedAt: { type: Date },
  },
  { timestamps: true }
);

ContactRequestSchema.index({ userIds: 1, status: 1 });

module.exports = mongoose.model("ContactRequest", ContactRequestSchema);
