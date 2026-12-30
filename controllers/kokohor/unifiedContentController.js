const mongoose = require("mongoose");
const UnifiedContent = require("../../models/kokohor/UnifiedContent");
const Contribution = require("../../models/kokohor/Contribution");
const { createFamilyNotifications, notifyMentionedUsers } = require("../../utils/notificationHelper");
const gamificationService = require("../../services/kokohor/gamificationService");
const { uploadToBackblaze } = require("../../utils/uploadToBackblaze");
const {
  canViewContent,
  visibilityFilterForFamilies,
  getUserFamilyIds,
  isFamilyMember,
} = require("../../middlewares/kokohor/familyAccess");
const { PUBLIC_FEED_ROOM, familyRoom, userRoom } = require("../../config/kokohor/socketRooms");
const { recordHashtags } = require("../../utils/kokohor/botEngine");
const { maybeScheduleBotReply } = require("../../utils/kokohor/botConversation");
const {
  notifyPostComment,
  notifyFamilyMessage,
} = require("../../utils/kokohor/notifyEvents");
const { getModeration } = require("../../utils/kokohor/moderation");
const Notification = require("../../models/kokohor/Notification");

const io = (req) => req.app.get("io");

/**
 * Uploads anything multer put on `req.files` (images[]/voiceNote, see
 * routes/kokohor/unifiedContent.routes.js's `uploadContentMedia`) to
 * Backblaze and returns the resulting `images`/`voiceNote` fields, same
 * shape the legacy per-type routes (news.routes.js etc.) already produce.
 * A pure-JSON request has no `req.files` at all, so this is a no-op then —
 * whatever `images`/`voiceNote` URLs the client already sent pass through
 * untouched via the `?? jsonImages` / `?? jsonVoiceNote` fallbacks.
 */
async function uploadedMediaFields(req, type, jsonImages, jsonVoiceNote) {
  // In a multipart request every non-file field is a string: existing images
  // (kept when editing) arrive JSON-encoded. Accept both shapes, and plain
  // URL strings, so nothing is dropped.
  const toImageList = (v) => {
    const parsed = parseJsonField(v, undefined);
    if (parsed === undefined) return undefined;
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .map((img) => (typeof img === "string" ? { url: img } : img))
      .filter((img) => img && typeof img.url === "string" && /^https?:\/\//i.test(img.url));
  };
  const keptImages = toImageList(jsonImages);
  const voiceFromJson = parseJsonField(jsonVoiceNote, undefined);

  if (!req.files) return { images: keptImages, voiceNote: voiceFromJson };

  let images = keptImages;
  if (req.files.images?.length) {
    // Upload in parallel (one slow upload no longer delays the rest), keep
    // the order the user picked them in, and add them after kept images.
    const uploaded = await Promise.all(
      req.files.images.map((file) =>
        uploadToBackblaze(file.buffer, file.originalname, `feed/${type}/images`, file.mimetype)
      )
    );
    images = [...(keptImages || []), ...uploaded.map((url) => ({ url }))];
  }

  let voiceNote = voiceFromJson;
  if (req.files.voiceNote?.[0]) {
    const file = req.files.voiceNote[0];
    const url = await uploadToBackblaze(file.buffer, file.originalname, `feed/${type}/voice-notes`, file.mimetype);
    voiceNote = { url, duration: Number(req.body.voiceDuration) || undefined };
  }

  return { images, voiceNote };
}

/**
 * A multipart request carries every field as a string, so `meta` and
 * `familyGroupIds` arrive JSON-encoded rather than as real arrays/objects —
 * unlike a JSON request, where express.json() already parsed them. Parse
 * defensively so `create`/`update` can treat both the same way.
 */
function parseJsonField(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** Rooms a given content item should be broadcast to. */
function roomsFor(content) {
  // A "message yourself" item never goes to the shared family room — only
  // back to the author's own per-user room (their other devices), matching
  // getFeed()'s $and filter above that excludes it from everyone else's fetch.
  if (content.meta?.toSelf === true) {
    // `content.author` may already be populated ({_id, firstName, ...}) by
    // the time this runs (create() populates before broadcasting) or still
    // a bare ObjectId (other call sites) — handle both.
    const authorId = content.author?._id || content.author;
    return [userRoom(authorId)];
  }
  // Restricted-audience system items (e.g. a Safety Net activity card, see
  // utils/kokohor/familyActivity.js) only go to the listed users + author.
  if (Array.isArray(content.meta?.audience) && content.meta.audience.length) {
    const authorId = String(content.author?._id || content.author);
    return [...new Set([...content.meta.audience.map(String), authorId])].map(userRoom);
  }
  if (content.visibility === "public") return [PUBLIC_FEED_ROOM];
  if (content.visibility === "family") return [familyRoom(content.family)];
  if (content.visibility === "family_group") {
    const ids = new Set((content.familyGroupIds || []).map(String));
    ids.add(String(content.family));
    return [...ids].map(familyRoom);
  }
  return [];
}

function broadcast(req, event, content) {
  const socketIo = io(req);
  if (!socketIo) return;
  for (const room of roomsFor(content)) socketIo.to(room).emit(event, content);
}

function normalizeFamilyGroupIds(body) {
  if (body.visibility !== "family_group") return [];
  const ids = Array.isArray(body.familyGroupIds) ? body.familyGroupIds : [];
  const set = new Set(ids.map(String));
  set.add(String(body.family));
  return [...set];
}

// --------------------------------------------------------------------------
// Create
// --------------------------------------------------------------------------

const GAMIFICATION_ACTION_BY_TYPE = {
  news: "CREATE_POST",
  note: "CREATE_NOTE",
  feature_note: "CREATE_NOTE",
  family_post: "CREATE_POST",
  task: "CREATE_POST",
  poll: "POLL_CREATED",
  report: "REPORT_SUBMITTED",
  suggestion: "CREATE_POST",
  donation: "CREATE_POST",
  feature: "CREATE_POST",
};

exports.create = async (req, res) => {
  try {
    const {
      type,
      family,
      visibility = "family",
      title,
      body,
      videoUrl,
      // Set by the offline outbox so a retried send is recognised as the
      // same message. Normal online composes omit it.
      clientTempId = null,
    } = req.body;
    // JSON body: already real types. Multipart body (req.files present):
    // these two arrive JSON-encoded strings — see parseJsonField's comment.
    const meta = parseJsonField(req.body.meta, {});
    const familyGroupIdsInput = parseJsonField(req.body.familyGroupIds, []);
    const mentionsInput = parseJsonField(req.body.mentions, []);

    if (!UnifiedContent.TYPES.includes(type) || UnifiedContent.SYSTEM_TYPES.includes(type)) {
      const allowed = UnifiedContent.TYPES.filter((t) => !UnifiedContent.SYSTEM_TYPES.includes(t));
      return res.status(400).json({ message: `Invalid type. Must be one of: ${allowed.join(", ")}` });
    }
    if (!family) return res.status(400).json({ message: "Choose a family to post to." });
    if (!mongoose.isValidObjectId(family)) {
      return res.status(400).json({ message: "That family id isn't valid." });
    }
    if (!UnifiedContent.schema.path("visibility").enumValues.includes(visibility)) {
      return res.status(400).json({ message: `Unknown visibility "${visibility}".` });
    }

    if (type === "family_post" && !UnifiedContent.FAMILY_POST_CONTENT_TYPES.includes(meta.contentType)) {
      return res.status(400).json({
        message: `family_post requires meta.contentType to be one of: ${UnifiedContent.FAMILY_POST_CONTENT_TYPES.join(", ")}`,
      });
    }

    const member = await isFamilyMember(req.user._id, family);
    if (!member) {
      return res.status(403).json({ code: "NOT_A_MEMBER", message: "You're not a member of this family." });
    }

    // FAMILY GROUP — a post shared with several families at once.
    // The author must belong to every family it is shared with (this was
    // never checked: any family id could be targeted), ids must be real ids
    // (a bad one surfaced as a bare 500), and at least one other family has
    // to be chosen (otherwise it is just a family post).
    let groupIds = [];
    if (visibility === "family_group") {
      const raw = Array.isArray(familyGroupIdsInput) ? familyGroupIdsInput : [];
      const others = [...new Set(raw.map((id) => String(id?._id || id)))].filter((id) => id !== String(family));
      const bad = others.find((id) => !mongoose.isValidObjectId(id));
      if (bad) return res.status(400).json({ message: "One of the selected families isn't valid." });
      if (!others.length) {
        return res.status(400).json({
          code: "GROUP_NEEDS_FAMILIES",
          message: "Choose at least one other family to share this post with, or post it to one family only.",
        });
      }
      const Family = require("../../models/kokohor/Family");
      const targets = await Family.find({ _id: { $in: others } }).select("familyName owner members status").lean();
      const uid = String(req.user._id);
      const asIds = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String);
      for (const id of others) {
        const fam = targets.find((t) => String(t._id) === id);
        if (!fam) return res.status(404).json({ message: "One of the selected families no longer exists." });
        if (![...asIds(fam.owner), ...asIds(fam.members)].includes(uid)) {
          return res.status(403).json({
            code: "NOT_A_MEMBER",
            message: `You're not a member of ${fam.familyName || "one of the selected families"}, so you can't share this post there.`,
          });
        }
      }
      groupIds = [String(family), ...others];
    }

    console.log("[POST_SERVER] incoming create request:", {
      type,
      family,
      visibility,
      title,
      hasBody: !!body,
      bodyImages: JSON.stringify(req.body.images ?? null),
      files: (req.files || []).map((f) => ({ field: f.fieldname, name: f.originalname, size: f.size })),
    });

    // IDEMPOTENCY — before doing any work, including media uploads.
    //
    // A queued message whose first attempt actually reached the server but
    // whose acknowledgement was lost will be retried with the same
    // clientTempId. Returning the row that already exists makes the retry
    // a no-op from the user's side: they get the real message back, the
    // outbox marks it sent, and nothing is duplicated.
    //
    // 200 rather than 201: nothing was created by THIS request.
    if (clientTempId) {
      const existing = await UnifiedContent.findOne({
        author: req.user._id,
        clientTempId: String(clientTempId),
      }).populate(
        "author",
        "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot"
      );
      if (existing) {
        // Same envelope as the 201 below (`{ content }`) — the client reads
        // `res.data.content`, so a bare object here would arrive undefined
        // and the outbox would treat a delivered message as a failure.
        return res.status(200).json({ content: existing, duplicate: true });
      }
    }

    const { images, voiceNote } = await uploadedMediaFields(req, type, req.body.images, req.body.voiceNote);

    console.log("[POST_SERVER] resolved media — images:", JSON.stringify(images ?? null), "voiceNote:", JSON.stringify(voiceNote ?? null));

    const content = await UnifiedContent.create({
      type,
      family,
      author: req.user._id,
      visibility,
      familyGroupIds: groupIds,
      mentions: Array.isArray(mentionsInput) ? mentionsInput : [],
      title,
      body,
      images,
      videoUrl,
      voiceNote,
      meta,
      clientTempId: clientTempId ? String(clientTempId) : null,
    });

    await content.populate("author", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot");

    broadcast(req, "kokohor:feed:created", content);

    // Family chat message → notify the other members (minus the sender,
    // minus anyone who muted that family). Dedupe is keyed on the message
    // id, so a socket replay or a double submit notifies nobody twice.
    if (type === "message" && content.family) {
      notifyFamilyMessage({
        familyId: content.family,
        messageId: content._id,
        actorId: req.user._id,
        text: content.body || content.title || "",
      }).catch((e) =>
        console.error("[unifiedContent] family message notifications:", e.message)
      );
    }

    // Count hashtags from real posts toward the trends board, not just bot
    // ones — otherwise "trending" would only ever reflect generated content.
    // Fire-and-forget: a trends write must never fail a post.
    if (type !== "message") {
      recordHashtags([title, body].filter(Boolean).join(" "), {
        category: "general",
        byBot: false,
      }).catch((e) =>
        console.error("[unifiedContent] trend record failed:", e.message)
      );
    }

    const action = GAMIFICATION_ACTION_BY_TYPE[type];
    if (action) {
      gamificationService
        .award(req.user._id, action, { relatedId: content._id, familyId: family, io: io(req) })
        .catch((e) => console.error("[unifiedContent] gamification award failed:", e.message));
    }

    // Plain chat messages are delivered in real time via the socket broadcast
    // above; a push/in-app notification per message would spam every family
    // member on every keystroke-send, so "message" is deliberately excluded.
    if (type !== "message") {
      // Every family the post was shared with is told about it (only the
      // first one used to be).
      const notifyFamilies = groupIds.length ? groupIds : [family];
      await Promise.all(
        notifyFamilies.map((fid) =>
          createFamilyNotifications(fid, req.user._id, {
            type: typeToNotificationType(type),
            title: `New ${type.replace("_", " ")}`,
            message: title || body || `A new ${type} was posted`,
            relatedId: content._id,
          }).catch((e) => console.error("[unifiedContent] notification failed:", e.message))
        )
      );
    }

    if (content.mentions?.length) {
      const authorName = `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || "Someone";
      notifyMentionedUsers(content.mentions, req.user._id, {
        type: "MENTION",
        title: `${authorName} mentioned you`,
        message: title || body || "Tagged you in a post",
        relatedId: content._id,
        familyId: family,
      }).catch(() => {});
    }

    console.log("[POST_SERVER] saved post document:", {
      _id: content._id,
      type: content.type,
      images: JSON.stringify(content.images ?? null),
      imageCount: Array.isArray(content.images) ? content.images.length : 0,
    });

    res.status(201).json({ content });
  } catch (err) {
    // Lost the idempotency race: two retries of the same queued message
    // arrived close enough together that both passed the pre-check above,
    // and this one hit the unique (author, clientTempId) index.
    //
    // The other request created the message, so this is a success from the
    // caller's point of view — returning 500 here would make the outbox
    // mark a delivered message as failed and offer a retry that could
    // never succeed.
    if (err?.code === 11000 && req.body?.clientTempId) {
      try {
        const existing = await UnifiedContent.findOne({
          author: req.user._id,
          clientTempId: String(req.body.clientTempId),
        }).populate(
          "author",
          "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot"
        );
        if (existing) {
          return res.status(200).json({ content: existing, duplicate: true });
        }
      } catch (lookupErr) {
        console.error("[unifiedContent.create] duplicate lookup failed:", lookupErr);
      }
    }
    console.error("[unifiedContent.create]", err);
    // Bad input is the caller's to fix: say what was wrong instead of a
    // blanket "Failed to create content".
    if (err?.name === "ValidationError") {
      const first = Object.values(err.errors || {})[0];
      return res.status(400).json({ message: first?.message || "Some of the post's details aren't valid." });
    }
    if (err?.name === "CastError") {
      return res.status(400).json({ message: `The value for "${err.path}" isn't valid.` });
    }
    if (/Backblaze/i.test(err?.message || "")) {
      return res.status(502).json({ message: "Couldn't upload the attached files. Please try again." });
    }
    res.status(500).json({ message: "We couldn't publish that post. Please try again." });
  }
};

function typeToNotificationType(type) {
  const map = {
    news: "NEWS_UPDATE",
    task: "NEW_TASK",
    poll: "POLL_CREATED",
    suggestion: "NEW_SUGGESTION",
    report: "REPORT_SUBMITTED",
    donation: "DONATION_CREATED",
  };
  return map[type] || "FAMILY_UPDATE";
}

// --------------------------------------------------------------------------
// Read
// --------------------------------------------------------------------------

exports.getFeed = async (req, res) => {
  try {
    const { familyId } = req.params;
    const { type, page = 1, limit = 20 } = req.query;

    const member = await isFamilyMember(req.user._id, familyId);
    if (!member) return res.status(403).json({ message: "Not a member of this family" });

    const filter = {
      $and: [
        {
          $or: [
            { family: familyId },
            { familyGroupIds: familyId },
            { mentions: req.user._id },
            { "comments.mentions": req.user._id },
          ],
        },
        // A "message yourself" chat message (type: "message", meta.toSelf:
        // true) is only ever returned to its own author — everyone else's
        // feed fetch silently excludes it, same as a real private note
        // would. See also `roomsFor()` below, which stops it from ever
        // being socket-broadcast to the rest of the family in the first
        // place.
        { $or: [{ "meta.toSelf": { $ne: true } }, { author: req.user._id }] },
        // Restricted-audience system items (see roomsFor below).
        {
          $or: [
            { "meta.audience": { $exists: false } },
            { "meta.audience": { $size: 0 } },
            { "meta.audience": String(req.user._id) },
            { author: req.user._id },
          ],
        },
      ],
    };
    if (type) filter.type = type;

    // Hide content from users I've blocked.
    const mod = await getModeration(req.user._id);
    if (mod.blockedUsers.size) filter.author = { $nin: [...mod.blockedUsers] };
    // Hide content I "deleted for me" / ignored.
    filter.hiddenFor = { $ne: req.user._id };

    const skip = (Number(page) - 1) * Number(limit);
    const [items, total] = await Promise.all([
      UnifiedContent.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .populate("author", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot")
        .populate("originalAuthor", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot")
        // Comment authors were NOT populated here, only on the single-post
        // fetch — which is why a comment preview on the feed showed
        // "Someone" and a default avatar until you opened the post. Mongoose
        // batches this into one $in query for the whole page, so it is one
        // extra query per page rather than one per post.
        .populate(
          "comments.author",
          "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot"
        ),
      UnifiedContent.countDocuments(filter),
    ]);

    res.json({ items, total, page: Number(page), limit: Number(limit) });
  } catch (err) {
    console.error("[unifiedContent.getFeed]", err);
    res.status(500).json({ message: "Failed to fetch feed" });
  }
};

/**
 * GET /feed/tag/:tag — every post carrying a hashtag (what a trend is made
 * of), newest first. Public posts, plus posts in the reader's own families;
 * the same block / hide rules as the feeds.
 */
exports.getByHashtag = async (req, res) => {
  try {
    const raw = String(req.params.tag || "").replace(/^#/, "").trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{1,40}$/.test(raw)) {
      return res.status(400).json({ message: "Not a valid hashtag" });
    }
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const tagRe = new RegExp(`#${raw}(?![A-Za-z0-9_])`, "i");

    const Family = require("../../models/kokohor/Family");
    const myFamilies = await Family.find({ members: req.user._id }).distinct("_id");
    const mod = await getModeration(req.user._id);
    const filter = {
      $and: [
        { $or: [{ visibility: "public" }, { family: { $in: myFamilies } }] },
        { $or: [{ body: tagRe }, { title: tagRe }] },
      ],
      type: { $nin: ["message", "group_call"] },
      hiddenFor: { $ne: req.user._id },
    };
    if (mod.blockedUsers.size) filter.author = { $nin: [...mod.blockedUsers] };
    if (mod.blockedFamilies.size) {
      filter.$and.push({ family: { $nin: [...mod.blockedFamilies] } });
    }

    const [items, total] = await Promise.all([
      UnifiedContent.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("author", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot")
        .populate(
          "comments.author",
          "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot"
        ),
      UnifiedContent.countDocuments(filter),
    ]);
    res.json({ tag: raw, items, total, page, limit });
  } catch (err) {
    console.error("[unifiedContent.getByHashtag]", err);
    res.status(500).json({ message: "Failed to load posts for this trend" });
  }
};

exports.getPublicFeed = async (req, res) => {
  try {
    const { type, page = 1, limit = 20 } = req.query;
    const filter = { visibility: "public" };
    if (type) filter.type = type;
    const mod = await getModeration(req.user._id);
    if (mod.blockedUsers.size) filter.author = { $nin: [...mod.blockedUsers] };
    if (mod.blockedFamilies.size) filter.family = { $nin: [...mod.blockedFamilies] };
    filter.hiddenFor = { $ne: req.user._id };

    const skip = (Number(page) - 1) * Number(limit);
    const items = await UnifiedContent.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit))
      .populate("author", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot")
      // Same reason as the family feed above: without this, comment
      // previews render as "Someone" with a default avatar.
      .populate(
        "comments.author",
        "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot"
      );

    res.json({ items, page: Number(page), limit: Number(limit) });
  } catch (err) {
    console.error("[unifiedContent.getPublicFeed]", err);
    res.status(500).json({ message: "Failed to fetch public feed" });
  }
};

exports.getOne = async (req, res) => {
  try {
    const content = await UnifiedContent.findById(req.params.id)
      .populate("author", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot")
      .populate("comments.author", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot");
    if (!content) return res.status(404).json({ message: "Not found" });

    const allowed = await canViewContent(req.user._id, content);
    if (!allowed) return res.status(403).json({ message: "Not authorized to view this content" });

    if (!content.isRead.some((id) => id.toString() === req.user._id.toString())) {
      content.isRead.push(req.user._id);
      await content.save();
    }

    res.json({ content });
  } catch (err) {
    console.error("[unifiedContent.getOne]", err);
    res.status(500).json({ message: "Failed to fetch content" });
  }
};

// --------------------------------------------------------------------------
// Update / delete
// --------------------------------------------------------------------------

// Posts can be edited, or deleted for everyone, only within this long of
// being posted (item 1: "allow editing or deleting a post within 1 hour").
const EDIT_DELETE_WINDOW_MS = 60 * 60 * 1000;

exports.update = async (req, res) => {
  try {
    const content = await UnifiedContent.findById(req.params.id);
    if (!content) return res.status(404).json({ message: "Not found" });

    if (content.author.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Not authorized to edit this content" });
    }
    if (Date.now() - new Date(content.createdAt).getTime() > EDIT_DELETE_WINDOW_MS) {
      return res.status(403).json({ message: "The 1-hour edit window for this post has passed." });
    }

    // Same JSON-string-field handling as create() — see parseJsonField.
    const metaPatch = parseJsonField(req.body.meta, undefined);

    if (content.type === "family_post" && metaPatch?.contentType !== undefined
        && !UnifiedContent.FAMILY_POST_CONTENT_TYPES.includes(metaPatch.contentType)) {
      return res.status(400).json({
        message: `family_post requires meta.contentType to be one of: ${UnifiedContent.FAMILY_POST_CONTENT_TYPES.join(", ")}`,
      });
    }

    const { images: uploadedImages, voiceNote: uploadedVoiceNote } = await uploadedMediaFields(
      req,
      content.type,
      req.body.images,
      req.body.voiceNote
    );

    const patch = { ...req.body, images: uploadedImages, voiceNote: uploadedVoiceNote, meta: metaPatch };
    const editable = ["title", "body", "images", "videoUrl", "voiceNote", "meta"];
    for (const field of editable) {
      if (patch[field] !== undefined) {
        if (field === "meta") {
          content.meta = { ...(content.meta || {}), ...patch.meta };
          content.markModified("meta");
        } else {
          content[field] = patch[field];
        }
      }
    }

    content.editedAt = new Date();
    await content.save();
    broadcast(req, "kokohor:feed:updated", content);
    res.json({ content });
  } catch (err) {
    console.error("[unifiedContent.update]", err);
    res.status(500).json({ message: "Failed to update content" });
  }
};

/**
 * DELETE /feed/:id?scope=everyone|me
 *  - "everyone" (default, back-compat): author-only, hard delete, only
 *    within the 1-hour window.
 *  - "me": anyone who can see the post can hide it from their own feed,
 *    any time — the post itself is untouched for everyone else.
 */
exports.remove = async (req, res) => {
  try {
    const scope = req.query.scope === "me" || req.body?.scope === "me" ? "me" : "everyone";
    const content = await UnifiedContent.findById(req.params.id);
    if (!content) return res.status(404).json({ message: "Not found" });

    if (scope === "me") {
      const allowed = await canViewContent(req.user._id, content);
      if (!allowed) return res.status(403).json({ message: "Not authorized" });
      if (!content.hiddenFor.some((id) => id.toString() === req.user._id.toString())) {
        content.hiddenFor.push(req.user._id);
        await content.save();
      }
      return res.json({ message: "Hidden from your view" });
    }

    if (content.author.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Not authorized to delete this content" });
    }
    if (Date.now() - new Date(content.createdAt).getTime() > EDIT_DELETE_WINDOW_MS) {
      return res.status(403).json({ message: "The 1-hour delete window for this post has passed." });
    }

    await content.deleteOne();
    broadcast(req, "kokohor:feed:deleted", { _id: content._id, family: content.family, visibility: content.visibility, familyGroupIds: content.familyGroupIds });
    res.json({ message: "Deleted" });
  } catch (err) {
    console.error("[unifiedContent.remove]", err);
    res.status(500).json({ message: "Failed to delete content" });
  }
};

// --------------------------------------------------------------------------
// Social: comments, reactions, repost
// --------------------------------------------------------------------------

exports.addComment = async (req, res) => {
  try {
    const { text, parent = null, mentions = [] } = req.body;
    if (!text) return res.status(400).json({ message: "text is required" });

    const content = await UnifiedContent.findById(req.params.id);
    if (!content) return res.status(404).json({ message: "Not found" });

    const allowed = await canViewContent(req.user._id, content);
    if (!allowed) return res.status(403).json({ message: "Not authorized" });

    // Default to notifying whoever is being replied to (the parent comment's
    // author, or the post author for a top-level comment) even if the
    // client didn't explicitly @mention them — same as the app's requirement.
    const defaultTarget = parent
      ? content.comments.id(parent)?.author
      : content.author;
    const mentionIds = Array.from(
      new Set(
        [...(Array.isArray(mentions) ? mentions : []), defaultTarget]
          .filter(Boolean)
          .map(String)
      )
    );

    content.comments.push({ author: req.user._id, text, parent, mentions: mentionIds });
    await content.save();
    await content.populate("comments.author", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot");

    const comment = content.comments[content.comments.length - 1];
    broadcast(req, "kokohor:feed:comment", { contentId: content._id, comment });

    // If a person just replied to a bot, queue that bot to answer in 1–5
    // minutes. Fire-and-forget: a scheduling failure must never break
    // commenting, and the helper swallows its own errors.
    maybeScheduleBotReply({ content, comment, authorId: req.user._id }).catch(
      (e) => console.error("[unifiedContent] bot reply scheduling:", e.message)
    );

    // Notify the post author and everyone already in the thread. Dedupe is
    // enforced on the Notification collection, so a user who is both gets
    // exactly one. Fire-and-forget: a notification failure must not fail
    // the comment itself.
    notifyPostComment({ content, comment, actorId: req.user._id }).catch((e) =>
      console.error("[unifiedContent] comment notifications:", e.message)
    );

    gamificationService
      .award(req.user._id, "COMMENT", { relatedId: content._id, familyId: content.family, io: io(req) })
      .catch(() => {});

    const commenterName = `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || "Someone";
    notifyMentionedUsers(mentionIds, req.user._id, {
      type: "MENTION",
      title: parent ? `${commenterName} replied to your comment` : `${commenterName} commented on your post`,
      message: text.slice(0, 140),
      relatedId: content._id,
      familyId: content.family,
    }).catch(() => {});

    res.status(201).json({ comment });
  } catch (err) {
    console.error("[unifiedContent.addComment]", err);
    res.status(500).json({ message: "Failed to add comment" });
  }
};

exports.deleteComment = async (req, res) => {
  try {
    const { id, commentId } = req.params;
    const content = await UnifiedContent.findById(id);
    if (!content) return res.status(404).json({ message: "Not found" });

    const comment = content.comments.id(commentId);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    const isAuthor = comment.author.toString() === req.user._id.toString();
    const isContentOwner = content.author.toString() === req.user._id.toString();
    if (!isAuthor && !isContentOwner) {
      return res.status(403).json({ message: "Not authorized to delete this comment" });
    }

    comment.isDeleted = true;
    comment.text = "[deleted]";
    await content.save();

    broadcast(req, "kokohor:feed:comment-deleted", { contentId: content._id, commentId });
    res.json({ message: "Deleted" });
  } catch (err) {
    console.error("[unifiedContent.deleteComment]", err);
    res.status(500).json({ message: "Failed to delete comment" });
  }
};

/** Toggle behavior: same reaction again removes it; a different reaction replaces it. */
exports.toggleReaction = async (req, res) => {
  try {
    const { type } = req.body;
    if (!UnifiedContent.REACTION_TYPES.includes(type)) {
      return res.status(400).json({ message: `Invalid reaction type. Must be one of: ${UnifiedContent.REACTION_TYPES.join(", ")}` });
    }

    const content = await UnifiedContent.findById(req.params.id);
    if (!content) return res.status(404).json({ message: "Not found" });

    const allowed = await canViewContent(req.user._id, content);
    if (!allowed) return res.status(403).json({ message: "Not authorized" });

    const uid = req.user._id.toString();
    const existingIdx = content.reactions.findIndex((r) => r.user.toString() === uid);
    let action = "added";

    if (existingIdx === -1) {
      content.reactions.push({ user: req.user._id, type });
    } else if (content.reactions[existingIdx].type === type) {
      content.reactions.splice(existingIdx, 1);
      action = "removed";
    } else {
      content.reactions[existingIdx].type = type;
      action = "changed";
    }

    await content.save();
    broadcast(req, "kokohor:feed:reaction", {
      contentId: content._id,
      userId: uid,
      type,
      action,
      counts: reactionCounts(content.reactions),
    });

    if (action !== "removed" && content.author.toString() !== uid) {
      gamificationService
        .award(content.author, "RECEIVE_REACTION", { relatedId: content._id, familyId: content.family, io: io(req) })
        .catch(() => {});
    }

    res.json({ action, counts: reactionCounts(content.reactions) });
  } catch (err) {
    console.error("[unifiedContent.toggleReaction]", err);
    res.status(500).json({ message: "Failed to react" });
  }
};

function reactionCounts(reactions) {
  return reactions.reduce((acc, r) => {
    acc[r.type] = (acc[r.type] || 0) + 1;
    return acc;
  }, {});
}

/**
 * Repost to a new audience (e.g. from a family to public, or to another
 * family_group), explicitly preserving originalAuthor/originFamily.
 */
exports.repost = async (req, res) => {
  try {
    const original = await UnifiedContent.findById(req.params.id);
    if (!original) return res.status(404).json({ message: "Not found" });

    const allowed = await canViewContent(req.user._id, original);
    if (!allowed) return res.status(403).json({ message: "Not authorized to repost this content" });

    const { family, visibility = "family", familyGroupIds, note } = req.body;
    if (!family) return res.status(400).json({ message: "Target family is required" });

    const member = await isFamilyMember(req.user._id, family);
    if (!member) return res.status(403).json({ message: "Not a member of the target family" });

    const repost = await UnifiedContent.create({
      type: original.type,
      family,
      author: req.user._id,
      visibility,
      familyGroupIds: normalizeFamilyGroupIds({ visibility, family, familyGroupIds }),
      title: original.title,
      body: note ? `${note}\n\n${original.body || ""}`.trim() : original.body,
      images: original.images,
      videoUrl: original.videoUrl,
      voiceNote: original.voiceNote,
      meta: original.meta,
      repostOf: original._id,
      originalAuthor: original.originalAuthor || original.author,
      originFamily: original.originFamily || original.family,
    });

    await repost.populate("author", "firstName lastName profilePicture avatarConfig verificationStatus verificationBadgeVisible isBot");
    broadcast(req, "kokohor:feed:created", repost);

    gamificationService
      .award(req.user._id, "REPOST", { relatedId: repost._id, familyId: family, io: io(req) })
      .catch(() => {});

    res.status(201).json({ content: repost });
  } catch (err) {
    console.error("[unifiedContent.repost]", err);
    res.status(500).json({ message: "Failed to repost" });
  }
};

// --------------------------------------------------------------------------
// Type-specific actions
// --------------------------------------------------------------------------

exports.votePoll = async (req, res) => {
  try {
    const { optionIndex } = req.body;
    const content = await UnifiedContent.findById(req.params.id);
    if (!content || content.type !== "poll") return res.status(404).json({ message: "Poll not found" });

    const allowed = await canViewContent(req.user._id, content);
    if (!allowed) return res.status(403).json({ message: "Not authorized" });

    const options = content.meta?.options || [];
    if (!options[optionIndex]) return res.status(400).json({ message: "Invalid option index" });

    const uid = req.user._id.toString();
    // Remove any previous vote by this user across all options, then vote fresh.
    for (const opt of options) {
      opt.votes = (opt.votes || []).filter((v) => v.toString() !== uid);
    }
    options[optionIndex].votes = [...(options[optionIndex].votes || []), req.user._id];
    content.meta.options = options;
    content.markModified("meta");
    await content.save();

    broadcast(req, "kokohor:feed:updated", content);
    gamificationService.award(req.user._id, "POLL_VOTE", { relatedId: content._id, familyId: content.family, io: io(req) }).catch(() => {});

    res.json({ content });
  } catch (err) {
    console.error("[unifiedContent.votePoll]", err);
    res.status(500).json({ message: "Failed to vote" });
  }
};

exports.updateTaskStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const content = await UnifiedContent.findById(req.params.id);
    if (!content || content.type !== "task") return res.status(404).json({ message: "Task not found" });

    const isAssignee = content.meta?.assignedTo && content.meta.assignedTo.toString() === req.user._id.toString();
    const isAuthor = content.author.toString() === req.user._id.toString();
    if (!isAssignee && !isAuthor) return res.status(403).json({ message: "Not authorized to update this task" });

    content.meta = { ...(content.meta || {}), status };
    content.markModified("meta");
    await content.save();

    broadcast(req, "kokohor:feed:updated", content);
    if (status === "Completed") {
      gamificationService.award(content.author, "TASK_COMPLETED", { relatedId: content._id, familyId: content.family, io: io(req) }).catch(() => {});
    }

    res.json({ content });
  } catch (err) {
    console.error("[unifiedContent.updateTaskStatus]", err);
    res.status(500).json({ message: "Failed to update task" });
  }
};

/** Contribute to a "donation"-type UnifiedContent item. Keeps the real Contribution collection for auditability/payment-proof. */
exports.contribute = async (req, res) => {
  try {
    const campaign = await UnifiedContent.findById(req.params.id);
    if (!campaign || campaign.type !== "donation") return res.status(404).json({ message: "Campaign not found" });

    const allowed = await canViewContent(req.user._id, campaign);
    if (!allowed) return res.status(403).json({ message: "Not authorized" });

    const { amountSent, paymentProof, displayPreference } = req.body;
    if (!amountSent || !paymentProof?.url) {
      return res.status(400).json({ message: "amountSent and paymentProof.url are required" });
    }

    const contribution = await Contribution.create({
      campaign: campaign._id,
      contributor: req.user._id,
      amountSent,
      paymentProof,
      displayPreference,
    });

    broadcast(req, "kokohor:feed:donation-contribution", { campaignId: campaign._id, contributionId: contribution._id });
    res.status(201).json({ contribution });
  } catch (err) {
    console.error("[unifiedContent.contribute]", err);
    res.status(500).json({ message: "Failed to record contribution" });
  }
};

exports.verifyContribution = async (req, res) => {
  try {
    const { contributionId } = req.params;
    const { verificationStatus, rejectionReason } = req.body;
    if (!["VERIFIED", "REJECTED"].includes(verificationStatus)) {
      return res.status(400).json({ message: "verificationStatus must be VERIFIED or REJECTED" });
    }

    const contribution = await Contribution.findById(contributionId);
    if (!contribution) return res.status(404).json({ message: "Contribution not found" });

    const wasAlreadyVerified = contribution.verificationStatus === "VERIFIED";
    contribution.verificationStatus = verificationStatus;
    if (rejectionReason) contribution.rejectionReason = rejectionReason;
    await contribution.save();

    if (verificationStatus === "VERIFIED" && !wasAlreadyVerified) {
      await UnifiedContent.findByIdAndUpdate(contribution.campaign, {
        $inc: { "meta.totalRaised": contribution.amountSent },
      });
      gamificationService.award(contribution.contributor, "DONATION_MADE", { relatedId: contribution._id, io: io(req) }).catch(() => {});
    }

    res.json({ contribution });
  } catch (err) {
    console.error("[unifiedContent.verifyContribution]", err);
    res.status(500).json({ message: "Failed to verify contribution" });
  }
};


// --------------------------------------------------------------------------
// Unread counts (Families list badges + Families tab badge)
// --------------------------------------------------------------------------

/** Mongo filter: items in `familyId` that `userId` hasn't seen yet. */
function unreadFilter(userId, familyId, mod) {
  const uid = String(userId);
  const and = [
    { $or: [{ family: familyId }, { familyGroupIds: familyId }] },
    { author: { $ne: userId } },
    { isRead: { $ne: userId } },
    { "meta.toSelf": { $ne: true } },
    {
      $or: [
        { "meta.audience": { $exists: false } },
        { "meta.audience": { $size: 0 } },
        { "meta.audience": uid },
      ],
    },
  ];
  if (mod?.blockedUsers?.size) and.push({ author: { $nin: [...mod.blockedUsers] } });
  return { $and: and };
}

// GET /api/v1/feed/unread-counts -> { counts: { [familyId]: n }, total }
exports.getUnreadCounts = async (req, res) => {
  try {
    const familyIds = await getUserFamilyIds(req.user._id);
    const mod = await getModeration(req.user._id);
    const counts = {};
    await Promise.all(
      familyIds.map(async (fid) => {
        if (mod.blockedFamilies.has(String(fid))) {
          counts[fid] = 0;
          return;
        }
        counts[fid] = await UnifiedContent.countDocuments(unreadFilter(req.user._id, fid, mod));
      })
    );
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    res.json({ counts, total });
  } catch (err) {
    console.error("[unifiedContent.getUnreadCounts]", err);
    res.status(500).json({ message: "Failed to load unread counts" });
  }
};

// POST /api/v1/feed/family/:familyId/read — mark everything in a family as seen
exports.markFamilyRead = async (req, res) => {
  try {
    const { familyId } = req.params;
    const member = await isFamilyMember(req.user._id, familyId);
    if (!member) return res.status(403).json({ message: "Not a member of this family" });

    await Promise.all([
      UnifiedContent.updateMany(
        { $or: [{ family: familyId }, { familyGroupIds: familyId }], isRead: { $ne: req.user._id } },
        { $addToSet: { isRead: req.user._id } }
      ),
      // In-app notifications for this family are cleared too.
      Notification.updateMany(
        { recipient: req.user._id, familyId, isRead: false },
        { $set: { isRead: true } }
      ),
    ]);
    res.json({ success: true, familyId });
  } catch (err) {
    console.error("[unifiedContent.markFamilyRead]", err);
    res.status(500).json({ message: "Failed to mark family as read" });
  }
};
