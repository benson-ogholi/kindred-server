const mongoose = require("mongoose");

const safetyNetSchema = new mongoose.Schema(
  {
    family: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Family",
      required: true,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    title: {
      type: String,
      required: [true, "Title is required"],
      trim: true,
    },
    isRead: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    isEditable: {
      type: Boolean,
      default: true,
    },

    imageUrls: [{ type: String }],
    audioUrls: [{ type: String }],
    videoUrls: [{ type: String }],
    // Any other file (PDF, Word, spreadsheets, zips, files picked from a
    // folder ...). `folder` keeps the folder a file was picked from so the
    // app can group a folder upload back together.
    documents: {
      type: [
        {
          _id: false,
          url: { type: String, required: true },
          name: { type: String, default: "" },
          mimeType: { type: String, default: "" },
          size: { type: Number, default: 0 },
          folder: { type: String, default: "" },
        },
      ],
      default: [],
    },

    assignedUsers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    description: {
      type: String,
      required: [true, "description is required"],
      trim: true,
    },
    triggerDate: {
      type: Date,
      required: [true, "Trigger date is required"],
    },
    status: {
      type: String,
      enum: ["PENDING", "RELEASED", "CANCELLED"],
      default: "PENDING",
    },
    // Personal vault: nobody is assigned, it only lives in the creator's
    // Personal Notes. These three fields were used by the routes but were
    // missing from the schema, so Mongoose (strict mode) silently dropped
    // them: no linked note was ever created and "move to Trash" did nothing.
    shareToMe: {
      type: Boolean,
      default: false,
    },
    deletedAt: {
      type: Date,
      default: null,
      index: true,
    },
    purgeAfter: {
      type: Date,
      default: null,
      index: true,
    },
    releasedAt: {
      type: Date,
      default: null,
    },
    hiddenFor: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
  },
  { timestamps: true }
);

// Index to help with cron jobs searching for triggered nets
safetyNetSchema.index({ triggerDate: 1, status: 1 });

module.exports = mongoose.model("SafetyNet", safetyNetSchema);
