const mongoose = require("mongoose");

/**
 * A 24-hour Status/Story — a single media (or text) update that auto-expires.
 * `expiresAt` carries a TTL index so Mongo itself reaps expired docs; the
 * controller also filters `expiresAt: { $gt: now }` on every read so a
 * status never shows in the small window before Mongo's background TTL
 * sweep (which runs roughly every 60s) actually deletes it.
 *
 * `audience` controls who can see it, independent of blocking/moderation
 * (which is layered on top in the controller):
 *  - "everyone":  anyone who isn't blocking/blocked and isn't muting me.
 *  - "families":  only members of `familyIds` (empty familyIds + this mode
 *                  means "all families I'm in" — resolved in the controller
 *                  since it needs the author's live family membership).
 *  - "people":    only the users listed in `userIds`.
 *  - "exclude":   everyone EXCEPT the families in `excludeFamilyIds` and the
 *                  users in `excludeUserIds`.
 */
const StatusSchema = new mongoose.Schema(
  {
    author: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    mediaType: {
      type: String,
      enum: ["image", "video", "text"],
      required: true,
    },
    mediaUrl: { type: String, default: "" }, // empty for mediaType "text"
    caption: { type: String, default: "", maxlength: 500 },
    // Text-status styling (mediaType === "text").
    backgroundColor: { type: String, default: "#FFC107" },
    textColor: { type: String, default: "#0F0F0F" },

    audience: {
      mode: {
        type: String,
        enum: ["everyone", "families", "people", "exclude"],
        default: "everyone",
      },
      // mode "families": true = every family the author belongs to (resolved
      // live each read so leaving/joining a family takes effect immediately);
      // false = only the families listed in familyIds.
      allFamilies: { type: Boolean, default: true },
      familyIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Family" }],
      userIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      excludeFamilyIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Family" }],
      excludeUserIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    },

    viewers: [
      {
        _id: false,
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        viewedAt: { type: Date, default: Date.now },
        // "Hide not to tell" — the viewer chose not to appear in the
        // author's viewer list. The view still happened (and still counts
        // toward delivery/read bookkeeping elsewhere), it just isn't shown.
        hidden: { type: Boolean, default: false },
      },
    ],

    expiresAt: {
      type: Date,
      required: true,
      // TTL index: Mongo's background task deletes the document once this
      // time has passed (default expireAfterSeconds: 0 means "at expiresAt").
      index: { expires: 0 },
    },
  },
  { timestamps: true }
);

StatusSchema.index({ author: 1, createdAt: -1 });

module.exports = mongoose.model("Status", StatusSchema);
