const mongoose = require("mongoose");

const privateNoteSchema = new mongoose.Schema(
  {
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    title: {
      type: String,
      trim: true,
      default: "Untitled Note",
    },
    body: {
      type: String,
      default: "",
    },
    imageUrls: {
      type: [String],
      default: [],
    },
    audioUrls: {
      type: [String],
      default: [],
    },
    videoUrls: {
      type: [String],
      default: [],
    },
    sourceType: {
      type: String,
      enum: ["manual", "safety_net"],
      default: "manual",
    },
    sourceFamilyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Family",
      default: null,
    },
    sourceSafetyNetId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    triggerDate: {
      type: Date,
      default: null,
    },
    isPrivateOnly: {
      type: Boolean,
      default: true,
    },
    isDraft: {
      type: Boolean,
      default: false,
      index: true,
    },
    status: {
      type: String,
      enum: ["draft", "saved"],
      default: "saved",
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
  },
  {
    timestamps: true,
  }
);

privateNoteSchema.index({ ownerId: 1, deletedAt: 1, updatedAt: -1 });

module.exports =
  mongoose.models.PrivateNote || mongoose.model("PrivateNote", privateNoteSchema);