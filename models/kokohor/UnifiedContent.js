const mongoose = require("mongoose");

/**
 * UnifiedContent / "KokohorFeed"
 * -------------------------------------------------------------------------
 * Consolidates the previously-fragmented content modules (features, news,
 * task, report, suggestion, poll, donationCampaign, familyContent) plus a
 * brand-new "note" type into a single polymorphic model, distinguished by
 * `type` and carrying type-specific fields inside `meta`.
 *
 * Deliberately excluded from this consolidation: SafetyNet (its own
 * trigger-date/release/cron workflow) — it was not part of the fragmented
 * feed modules the brief asked to unify, so it keeps its own model/route.
 *
 * `Contribution` (payment-proof uploads against a donation) also stays a
 * separate collection for auditability, but now points its `campaign` ref at
 * a UnifiedContent document of type "donation" instead of the old
 * standalone DonationCampaign collection.
 */

const TYPES = [
  "news",
  "task",
  "report",
  "suggestion",
  "poll",
  "donation",
  "feature",
  "note",
  "feature_note",
  "family_post",
  "message",
  // System-generated (never created directly by clients — see
  // SYSTEM_TYPES below and controllers/kokohor/unifiedContentController.js):
  // "activity": a pointer card to an item living in a legacy collection
  //   (FamilyContent, DonationCampaign, Contribution, SafetyNet) so it shows
  //   in the Family Chat — see utils/kokohor/familyActivity.js.
  // "group_call": a group call log entry (completed or missed) posted when
  //   a group call ends — see sockets/kokohor/groupCallSocket.js.
  "activity",
  "group_call",
];

const SYSTEM_TYPES = ["activity", "group_call"];

const VISIBILITIES = ["public", "family", "family_group"];

/**
 * Valid `meta.contentType` values for `type: "family_post"` — copied
 * verbatim from the legacy FamilyContent model's `contentType` enum
 * (models/kokohor/FamilyContent.js), which `family_post` was always meant
 * to subsume (see the field-shape comment on `meta` below). Kept as its
 * own list rather than a top-level `TYPES` entry each, since these are
 * FamilyContent *categories*, not distinct UnifiedContent shapes — they all
 * share the same rich metadata bag FamilyContent already defined.
 */
const FAMILY_POST_CONTENT_TYPES = [
  "Family Tree",
  "Family History",
  "Village Story",
  "Village Tradition",
  "Language Lesson",
  "King",
  "Patriarch",
  "Hero",
  "Resolution",
  "Suggestion Box",
  "My Village",
  "Key Date",
  "Task",
  "History",
];

const REACTION_TYPES = ["like", "haha", "love", "support", "sad", "wow"];

const ReactionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, enum: REACTION_TYPES, required: true },
  },
  { timestamps: true, _id: false }
);

/**
 * A frozen copy of an author's identity, written when the account behind it
 * is about to be deleted while its content is deliberately kept (see the
 * "delete bot accounts only" admin action). Without this, populate() returns
 * null for a deleted author and every one of those posts renders with a
 * blank name and avatar.
 *
 * It is only ever read as a FALLBACK — while the account still exists the
 * live user document always wins, so a profile edit is never shadowed by a
 * stale snapshot.
 */
/**
 * A single user's flag on a piece of content. One per user per item is
 * enforced by the route, so `flags.length` is a true count of distinct
 * reporters rather than a tally of repeat taps.
 */
const FLAG_REASONS = [
  "spam",
  "harassment",
  "hate_speech",
  "misinformation",
  "nudity",
  "violence",
  "scam",
  "other",
];

const FlagSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reason: { type: String, enum: FLAG_REASONS, default: "other" },
    notes: { type: String, default: "", trim: true, maxlength: 500 },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const AuthorSnapshotSchema = new mongoose.Schema(
  {
    _id: { type: mongoose.Schema.Types.ObjectId },
    firstName: { type: String, default: "" },
    lastName: { type: String, default: "" },
    profilePicture: { type: String, default: null },
    avatarConfig: { type: mongoose.Schema.Types.Mixed, default: null },
    isBot: { type: Boolean, default: false },
    verificationStatus: { type: String, default: null },
    verificationBadgeVisible: { type: Boolean, default: false },
    capturedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const CommentSchema = new mongoose.Schema(
  {
    author: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // Fallback identity if the author account is later deleted — see
    // AuthorSnapshotSchema above.
    authorSnapshot: { type: AuthorSnapshotSchema, default: null },
    text: { type: String, required: true, trim: true },
    // Self-reference for one level (or more, if the client wants) of threaded replies.
    parent: { type: mongoose.Schema.Types.ObjectId, default: null },
    // Users @mentioned in this comment's text (notified + granted access to
    // the post, even if they weren't already able to see it).
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const UnifiedContentSchema = new mongoose.Schema(
  {
    type: { type: String, enum: TYPES, required: true, index: true },

    // "Home" family — where the item was created / originally posted.
    family: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Family",
      required: true,
      index: true,
    },

    author: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

    /**
     * Client-generated id for an offline-queued send.
     *
     * The app assigns this before the message leaves the device, so a
     * retry after a dropped connection carries the same value and can be
     * recognised as the SAME message rather than a second one. Absent for
     * anything composed online in the normal way.
     */
    clientTempId: { type: String, default: null },
    authorSnapshot: { type: AuthorSnapshotSchema, default: null },

    /* 🚩 MODERATION */
    flags: { type: [FlagSchema], default: [] },
    flagCount: { type: Number, default: 0, index: true },
    isFlagged: { type: Boolean, default: false, index: true },
    moderation: {
      state: {
        type: String,
        enum: ["pending", "reviewed", "dismissed", "removed"],
        default: "pending",
      },
      reviewedAt: { type: Date, default: null },
      reviewedBy: { type: String, default: null },
      note: { type: String, default: null },
    },

    visibility: {
      type: String,
      enum: VISIBILITIES,
      default: "family",
      index: true,
    },

    // Only meaningful when visibility === "family_group". Must contain 2+
    // family ids (including `family` itself) — enforced in the controller,
    // not here, since Mongoose path validators can't easily see sibling
    // array length requirements cleanly alongside conditional-required.
    familyGroupIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Family" }],

    // Users @mentioned directly in the post body — notified, and always
    // allowed to view the post even if its visibility would otherwise hide
    // it from them (same idea as being added to familyGroupIds).
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    // ---- Common display fields (not every type uses every field) ----
    title: { type: String, trim: true },
    body: { type: String, trim: true },
    images: [{ url: String, publicId: String }],
    videoUrl: String,
    voiceNote: { url: String, duration: Number },

    // ---- Type-specific payload ----
    // note/feature_note: title, body, tags, pinned, color/category, checklist, reminders
    // poll: options[{text, votes}], endDate, status
    // task: assignedTo, deadline, status
    // donation: purpose, targetAmount, minimumDonation, deadline, accountDetails, totalRaised, status
    // report: expectations, workDone, status, completionPercentage, proofLinks, sharedWith
    // suggestion: isAnonymous, status
    // family_post: contentType (legacy FamilyContent.contentType), plus its rich metadata bag
    // message: plain free-text chat message within a family (or to self, see `meta.toSelf`);
    //   body carries the text; meta: { toSelf?: boolean } — no other fields used
    // activity: meta: { sourceType, sourceId, action, contentType?, toSelf?, audience?: [userId] }
    // group_call: meta: { callId, callType, status: "ended"|"missed", duration, familyIds,
    //   initiatorId, invitedIds, joinedIds }
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },

    // ---- Social layer (shared by every type) ----
    reactions: [ReactionSchema],
    comments: [CommentSchema],

    // ---- Repost / share-to-new-audience ----
    repostOf: { type: mongoose.Schema.Types.ObjectId, ref: "UnifiedContent", default: null },
    originalAuthor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    originFamily: { type: mongoose.Schema.Types.ObjectId, ref: "Family", default: null },

    isRead: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    // Edit/delete-for-everyone are allowed only within 1 hour of posting
    // (checked in the controller against `createdAt`); this just records
    // that an edit happened.
    editedAt: { type: Date, default: null },
    // "Ignore"/"delete for me" — hidden from these users' own feeds, any
    // time, no window. Content stays live for everyone else.
    hiddenFor: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  },
  { timestamps: true }
);

UnifiedContentSchema.index({ family: 1, createdAt: -1 });
UnifiedContentSchema.index({ visibility: 1, createdAt: -1 });
UnifiedContentSchema.index({ type: 1, family: 1 });
UnifiedContentSchema.index({ familyGroupIds: 1 });
UnifiedContentSchema.index({ repostOf: 1 });

UnifiedContentSchema.pre("save", function () {
  if (!this.isRead) this.isRead = [];
  if (this.isNew && this.author && !this.isRead.some((id) => id.toString() === this.author.toString())) {
    this.isRead.push(this.author);
  }
});

UnifiedContentSchema.index({ type: 1, "meta.sourceId": 1 });

/* ─────────────────── deleted-author fallback (central) ──────────────────
 * When an author account has been deleted but its content was deliberately
 * kept, `populate("author")` yields null. Rather than teach all fifteen
 * populate call sites about snapshots, the substitution happens here, once,
 * for every read of this collection.
 *
 * Only a NULL populated author is substituted. An un-populated ObjectId is
 * left exactly as-is, so queries that rely on `author` being an id keep
 * working, and a live account always takes precedence over its snapshot.
 */
function hydrateDeletedAuthors(doc) {
  if (!doc || typeof doc !== "object") return;

  const fill = (holder) => {
    if (!holder) return;
    const snap = holder.authorSnapshot;
    if (!snap) return;
    // Populated-but-missing is the only case we repair.
    if (holder.author !== null && holder.author !== undefined) return;
    holder.author = {
      _id: snap._id || null,
      firstName: snap.firstName || "",
      lastName: snap.lastName || "",
      profilePicture: snap.profilePicture || null,
      avatarConfig: snap.avatarConfig || null,
      verificationStatus: snap.verificationStatus || null,
      verificationBadgeVisible: Boolean(snap.verificationBadgeVisible),
      isBot: Boolean(snap.isBot),
      isDeletedAccount: true,
    };
  };

  fill(doc);
  if (Array.isArray(doc.comments)) doc.comments.forEach(fill);
}

// Covers find / findOne / findById / findOneAndUpdate, lean or hydrated.
UnifiedContentSchema.post("find", function (docs) {
  if (Array.isArray(docs)) docs.forEach(hydrateDeletedAuthors);
});
UnifiedContentSchema.post("findOne", hydrateDeletedAuthors);
UnifiedContentSchema.post("findOneAndUpdate", hydrateDeletedAuthors);
// `doc.populate(...)` on an already-loaded document goes through this one.
UnifiedContentSchema.post("save", hydrateDeletedAuthors);

UnifiedContentSchema.index({ isFlagged: 1, flagCount: -1, createdAt: -1 });

/**
 * Idempotency for offline-queued sends.
 *
 * Scoped to (author, clientTempId) rather than clientTempId alone: the id
 * is generated on a device and two devices could in principle mint the
 * same string, which must not let one user's retry collide with another's
 * message.
 *
 * Partial, so the millions of rows with no clientTempId are not indexed
 * and `null` never collides with `null` — a plain unique index would
 * reject every normal post after the first.
 */
UnifiedContentSchema.index(
  { author: 1, clientTempId: 1 },
  { unique: true, partialFilterExpression: { clientTempId: { $type: "string" } } }
);

UnifiedContentSchema.statics.FLAG_REASONS = FLAG_REASONS;
UnifiedContentSchema.statics.TYPES = TYPES;
UnifiedContentSchema.statics.SYSTEM_TYPES = SYSTEM_TYPES;
UnifiedContentSchema.statics.VISIBILITIES = VISIBILITIES;
UnifiedContentSchema.statics.REACTION_TYPES = REACTION_TYPES;
UnifiedContentSchema.statics.FAMILY_POST_CONTENT_TYPES = FAMILY_POST_CONTENT_TYPES;

module.exports = mongoose.model("UnifiedContent", UnifiedContentSchema);
