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
    // Mirror of the linked vault's state, so the Notes list can show it
    // without a second request.
    safetyNetStatus: {
      type: String,
      enum: ["PENDING", "RELEASED", "CANCELLED", null],
      default: null,
    },
    // "creator": the vault author's own copy (two-way synced with the vault
    // while it is still sealed). "recipient": the copy an assigned member
    // receives when the vault opens.
    safetyNetRole: {
      type: String,
      enum: ["creator", "recipient", null],
      default: null,
    },
    // Locked notes are read-only: a vault that has opened, a vault its
    // author sealed against edits, and every recipient copy.
    locked: {
      type: Boolean,
      default: false,
    },
    // Family this note was written from (Personal Notes module of a circle).
    familyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Family",
      default: null,
    },
    // Client-generated id: makes "create" idempotent, so a note written
    // offline and retried on reconnect can never be saved twice.
    clientId: {
      type: String,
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
// One note per (owner, vault) and per (owner, clientId).
privateNoteSchema.index(
  { ownerId: 1, sourceSafetyNetId: 1 },
  { unique: true, partialFilterExpression: { sourceSafetyNetId: { $type: "objectId" } } },
);
privateNoteSchema.index(
  { ownerId: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: "string" } } },
);

module.exports =
  mongoose.models.PrivateNote || mongoose.model("PrivateNote", privateNoteSchema);