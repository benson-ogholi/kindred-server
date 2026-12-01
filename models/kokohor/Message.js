const mongoose = require("mongoose");

const MessageSchema = new mongoose.Schema({
  roomUuid: {
    type: String,
    required: true,
    index: true,
  },
  message: {
    type: String,
    required: true,
  },
  senderName: {
    type: String,
    required: true,
  },
  senderId: {
    type: String,
    required: true,
    index: true,
  },
  receiverId: {
    type: String,
    required: true,
    index: true,
  },
  messageUuid: {
    type: String,
    unique: true,
  },
  messageType: {
    type: String,
    enum: ["text", "voice", "image", "video", "call", "gif"],
    default: "text",
  },
  // GIF messages reuse `imageuri` for the actual GIF url; this carries a
  // static preview/thumbnail when the provider gives one (falls back to
  // imageuri on the client when empty).
  gifPreviewUrl: {
    type: String,
    default: "",
  },
  imageuri: {
    type: String,
    default: "",
  },
  videouri: {
    type: String,
    default: "",
  },
  audioUri: {
    type: String,
    default: "",
  },
  duration: {
    type: Number,
    default: 0, // voice note length, or call length for messageType "call"
  },
  // Only for messageType "call" (set by index.js's createCallMessage). Was
  // previously read by `get_calls` but never stored, so every call showed
  // as "ended".
  callStatus: {
    type: String,
    enum: ["missed", "ended", "rejected"],
  },
  callType: {
    type: String,
    enum: ["audio", "video"],
  },
  isRead: {
    type: Boolean,
    default: false,
  },
  deliveredAt: { type: Date, default: null },
  readAt: { type: Date, default: null },

  // ---- Edit / delete (1-hour window, enforced in messageSocket.js) ----
  editedAt: { type: Date, default: null },
  // Soft "delete for everyone" — content is cleared, doc stays as a
  // tombstone so the thread shows "This message was deleted".
  deletedForEveryone: { type: Boolean, default: false },
  // "Delete for me" — hidden from these users' own message list only,
  // any time, no window. Still visible to the other party.
  hiddenFor: [{ type: String }],

  // ---- Reactions (emoji, one per user — re-reacting replaces it) ----
  reactions: [
    {
      _id: false,
      userId: { type: String, required: true },
      emoji: { type: String, required: true },
    },
  ],

  // ---- Reply-to-message ----
  replyTo: {
    messageUuid: { type: String },
    preview: { type: String }, // short text/caption snapshot of the original
    senderName: { type: String },
  },

  receiverProfilePicture: {
    type: String,
    default: "",
  },
  senderProfilePicture: {
    type: String,
    default: "",
  },
  timestamp: {
    type: Date,
    default: Date.now,
    index: true,
  },
});

// Indexes for performance
MessageSchema.index({ roomUuid: 1, timestamp: -1 });
MessageSchema.index({ receiverId: 1, isRead: 1 });

module.exports = mongoose.model("Message", MessageSchema);
