const mongoose = require("mongoose");

/**
 * App-wide announcement shown in the top banner.
 *
 * An announcement is "active" when now is between startDate and deadline.
 * Creation/management is restricted to the authorized sender emails (see
 * utils/kokohor/authorizedSenders.js) and enforced in the route layer.
 */
const AnnouncementSchema = new mongoose.Schema(
  {
    title: { type: String, trim: true, default: "" },
    message: { type: String, required: true, trim: true },

    /** Preset tags plus "custom" for anything else; customType carries the label. */
    type: {
      type: String,
      enum: ["announcement", "warning", "info", "maintenance", "custom"],
      default: "announcement",
    },
    customType: { type: String, trim: true, default: "" },

    // Window the banner is live for. Both required: an announcement with no
    // deadline would otherwise stay up forever.
    startDate: { type: Date, required: true },
    deadline: { type: Date, required: true },

    /** false → the banner can't be dismissed and stays until the deadline. */
    isClosable: { type: Boolean, default: true },

    backgroundColor: { type: String, default: "#FFD000" },
    textColor: { type: String, default: "#1A1A1A" },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    createdByEmail: { type: String, default: "" },

    /** Lets a sender retire a banner early without deleting the record. */
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// The banner query is "active, in window, newest first" on every app open.
AnnouncementSchema.index({ isActive: 1, startDate: 1, deadline: 1 });

/** Resolved label for display: the custom label when type is "custom". */
AnnouncementSchema.methods.displayType = function () {
  return this.type === "custom" && this.customType ? this.customType : this.type;
};

module.exports =
  mongoose.models.Announcement || mongoose.model("Announcement", AnnouncementSchema);
