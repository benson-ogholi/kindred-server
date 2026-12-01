const Status = require("../../models/kokohor/Status");
const Family = require("../../models/kokohor/Family");
const User = require("../../models/kokohor/User");
const { uploadToBackblaze } = require("../../utils/uploadToBackblaze");
const { getModeration } = require("../../utils/kokohor/moderation");

const STATUS_TTL_MS = 24 * 60 * 60 * 1000;
// Same ballpark as chat media (routes/kokohor/unifiedContent.routes.js uses
// 15MB for post photos); video stories get a bit more headroom.
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

async function familiesOf(userId) {
  const families = await Family.find({ $or: [{ owner: userId }, { members: userId }] })
    .select("_id")
    .lean();
  return families.map((f) => String(f._id));
}

const toStr = (v) => (v && v._id ? String(v._id) : v ? String(v) : "");

/**
 * Can `viewerId` see this status, given its audience rule and the
 * blocking/muting relationship between the two? Blocking is absolute in
 * both directions (neither side ever sees the other's content); muting a
 * status author only hides them from MY list, so it's applied by the
 * caller (getStatuses), not here.
 */
async function canViewStatus(viewerId, status, viewerFamilyIds) {
  const authorId = toStr(status.author);
  if (authorId === String(viewerId)) return true;

  const mod = await getModeration(viewerId);
  if (mod.blockedUsers.has(authorId)) return false;

  const audience = status.audience || { mode: "everyone" };
  switch (audience.mode) {
    case "everyone":
      return true;
    case "families": {
      if (audience.allFamilies) {
        // Shares at least one family with the author.
        const authorFamilyIds = await familiesOf(authorId);
        return authorFamilyIds.some((id) => viewerFamilyIds.includes(id));
      }
      const allowed = (audience.familyIds || []).map(toStr);
      return allowed.some((id) => viewerFamilyIds.includes(id));
    }
    case "people":
      return (audience.userIds || []).map(toStr).includes(String(viewerId));
    case "exclude": {
      const excludedUsers = (audience.excludeUserIds || []).map(toStr);
      if (excludedUsers.includes(String(viewerId))) return false;
      const excludedFamilies = (audience.excludeFamilyIds || []).map(toStr);
      if (excludedFamilies.some((id) => viewerFamilyIds.includes(id))) return false;
      return true;
    }
    default:
      return true;
  }
}

/** POST /status — create a 24h status. Accepts multipart (media) or JSON (text). */
exports.create = async (req, res) => {
  try {
    const { mediaType, caption = "", backgroundColor, textColor } = req.body;
    if (!["image", "video", "text"].includes(mediaType)) {
      return res.status(400).json({ message: "mediaType must be image, video, or text" });
    }

    let audience = { mode: "everyone" };
    if (req.body.audience) {
      try {
        audience = typeof req.body.audience === "string" ? JSON.parse(req.body.audience) : req.body.audience;
      } catch {
        return res.status(400).json({ message: "Invalid audience payload" });
      }
    }
    if (!["everyone", "families", "people", "exclude"].includes(audience.mode)) {
      return res.status(400).json({ message: "Invalid audience.mode" });
    }
    if (audience.mode === "people" && !(audience.userIds || []).length) {
      return res.status(400).json({ message: "Pick at least one person for a people-only status." });
    }

    let mediaUrl = "";
    if (mediaType !== "text") {
      const file = req.file || (req.files && req.files[0]);
      if (!file) return res.status(400).json({ message: "Media file is required for this status type." });

      const limit = mediaType === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
      if (file.size > limit) {
        return res.status(400).json({
          message: `${mediaType === "video" ? "Videos" : "Photos"} must be under ${Math.round(limit / (1024 * 1024))}MB.`,
        });
      }

      const ext = mediaType === "video" ? "mp4" : "jpg";
      const fileName = `status/${mediaType}s/${req.user._id}_${Date.now()}.${ext}`;
      mediaUrl = await uploadToBackblaze(file.buffer, fileName, "chat_attachments");
    }

    const status = await Status.create({
      author: req.user._id,
      mediaType,
      mediaUrl,
      caption: String(caption).slice(0, 500),
      backgroundColor: backgroundColor || "#FFC107",
      textColor: textColor || "#0F0F0F",
      audience: {
        mode: audience.mode,
        allFamilies: audience.mode === "families" ? audience.allFamilies !== false : true,
        familyIds: audience.familyIds || [],
        userIds: audience.userIds || [],
        excludeFamilyIds: audience.excludeFamilyIds || [],
        excludeUserIds: audience.excludeUserIds || [],
      },
      expiresAt: new Date(Date.now() + STATUS_TTL_MS),
    });

    const populated = await status.populate("author", "firstName lastName profilePicture verificationStatus verificationBadgeVisible");
    res.status(201).json({ status: populated });
  } catch (err) {
    console.error("[status.create]", err);
    res.status(500).json({ message: "Failed to post status" });
  }
};

/**
 * GET /status — everyone's live (non-expired) statuses I'm allowed to see,
 * grouped by author, excluding anyone I've blocked, who's blocked me, or
 * whose statuses I've muted.
 */
exports.list = async (req, res) => {
  try {
    const now = new Date();
    const mod = await getModeration(req.user._id);
    const me = await User.findById(req.user._id).select("mutedStatusUsers mutedStatusFamilies").lean();
    const mutedUsers = new Set((me?.mutedStatusUsers || []).map(toStr));
    const mutedFamilies = new Set((me?.mutedStatusFamilies || []).map(toStr));

    const viewerFamilyIds = await familiesOf(req.user._id);

    const candidates = await Status.find({ expiresAt: { $gt: now } })
      .sort({ createdAt: 1 })
      .populate("author", "firstName lastName profilePicture verificationStatus verificationBadgeVisible")
      .lean();

    const visible = [];
    for (const s of candidates) {
      const authorId = toStr(s.author?._id || s.author);
      if (mod.blockedUsers.has(authorId)) continue;
      if (mutedUsers.has(authorId)) continue;
      // eslint-disable-next-line no-await-in-loop
      const authorBlocksMe = (await User.exists({ _id: authorId, blockedUsers: req.user._id })) || false;
      if (authorBlocksMe) continue;
      if (authorId !== String(req.user._id)) {
        // eslint-disable-next-line no-await-in-loop
        const authorFamilyIds = await familiesOf(authorId);
        if (authorFamilyIds.some((id) => mutedFamilies.has(id))) continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const can = await canViewStatus(req.user._id, s, viewerFamilyIds);
      if (!can) continue;
      visible.push(s);
    }

    // Group by author for the status-bar UI: [{ author, statuses: [...] }]
    const byAuthor = new Map();
    for (const s of visible) {
      const authorId = toStr(s.author?._id || s.author);
      if (!byAuthor.has(authorId)) byAuthor.set(authorId, { author: s.author, statuses: [] });
      byAuthor.get(authorId).statuses.push(s);
    }

    const groups = Array.from(byAuthor.values()).sort((a, b) => {
      // My own statuses first, then most-recently-updated authors first.
      if (toStr(a.author?._id) === String(req.user._id)) return -1;
      if (toStr(b.author?._id) === String(req.user._id)) return 1;
      const aLast = a.statuses[a.statuses.length - 1].createdAt;
      const bLast = b.statuses[b.statuses.length - 1].createdAt;
      return new Date(bLast) - new Date(aLast);
    });

    res.json({ groups });
  } catch (err) {
    console.error("[status.list]", err);
    res.status(500).json({ message: "Failed to load statuses" });
  }
};

/**
 * POST /status/:id/view — mark as viewed by me (idempotent).
 * Body: { hidden?: boolean } — "hide my view" (stealth), so I don't show up
 * in the author's viewer list even though the view is still recorded.
 */
exports.markViewed = async (req, res) => {
  try {
    const status = await Status.findById(req.params.id);
    if (!status) return res.status(404).json({ message: "Not found" });
    const hidden = req.body?.hidden === true;
    const existing = status.viewers.find((v) => String(v.userId) === String(req.user._id));
    if (existing) {
      if (hidden !== existing.hidden) {
        existing.hidden = hidden;
        await status.save();
      }
    } else if (String(status.author) !== String(req.user._id)) {
      status.viewers.push({ userId: req.user._id, viewedAt: new Date(), hidden });
      await status.save();
    }
    res.json({ message: "ok" });
  } catch (err) {
    console.error("[status.markViewed]", err);
    res.status(500).json({ message: "Failed to mark status viewed" });
  }
};

/**
 * POST /status/:id/hide-view — toggle stealth on my own view after the
 * fact (e.g. the viewer changes their mind from the viewer-list screen).
 * Body: { hidden: boolean }
 */
exports.setViewHidden = async (req, res) => {
  try {
    const status = await Status.findById(req.params.id);
    if (!status) return res.status(404).json({ message: "Not found" });
    const existing = status.viewers.find((v) => String(v.userId) === String(req.user._id));
    if (!existing) return res.status(404).json({ message: "You haven't viewed this status" });
    existing.hidden = req.body?.hidden === true;
    await status.save();
    res.json({ message: "ok", hidden: existing.hidden });
  } catch (err) {
    console.error("[status.setViewHidden]", err);
    res.status(500).json({ message: "Failed to update view visibility" });
  }
};

/** DELETE /status/:id — author only, any time. */
exports.remove = async (req, res) => {
  try {
    const status = await Status.findById(req.params.id);
    if (!status) return res.status(404).json({ message: "Not found" });
    if (String(status.author) !== String(req.user._id)) {
      return res.status(403).json({ message: "Not authorized" });
    }
    await status.deleteOne();
    res.json({ message: "Deleted" });
  } catch (err) {
    console.error("[status.remove]", err);
    res.status(500).json({ message: "Failed to delete status" });
  }
};

/**
 * GET /status/:id/viewers — author only: who's seen it. Viewers who chose
 * "hide my view" are left out of the list entirely, but still counted in
 * `totalViews` so the author's count isn't visibly wrong.
 */
exports.getViewers = async (req, res) => {
  try {
    const status = await Status.findById(req.params.id).populate(
      "viewers.userId",
      "firstName lastName profilePicture"
    );
    if (!status) return res.status(404).json({ message: "Not found" });
    if (String(status.author) !== String(req.user._id)) {
      return res.status(403).json({ message: "Not authorized" });
    }
    const visible = status.viewers.filter((v) => !v.hidden);
    res.json({ viewers: visible, totalViews: status.viewers.length });
  } catch (err) {
    console.error("[status.getViewers]", err);
    res.status(500).json({ message: "Failed to load viewers" });
  }
};

/**
 * POST /status/:id/forward — send this status (its media/caption) as a
 * chat message to one or more contacts, WhatsApp-style. Works for your own
 * statuses and anyone else's you're allowed to view. Each recipient gets a
 * normal 1-1 message (subject to the usual first-contact request gate).
 * Body: { toUserIds: string[] }
 */
exports.forward = async (req, res) => {
  try {
    const toUserIds = Array.isArray(req.body?.toUserIds) ? req.body.toUserIds.filter(Boolean) : [];
    if (!toUserIds.length) {
      return res.status(400).json({ message: "Pick at least one person to forward to." });
    }

    const status = await Status.findById(req.params.id).populate("author", "firstName lastName");
    if (!status) return res.status(404).json({ message: "Not found" });

    const now = new Date();
    if (status.expiresAt <= now) {
      return res.status(410).json({ message: "This status has expired." });
    }

    if (String(status.author?._id || status.author) !== String(req.user._id)) {
      const viewerFamilyIds = await familiesOf(req.user._id);
      const can = await canViewStatus(req.user._id, status, viewerFamilyIds);
      if (!can) return res.status(403).json({ message: "Not authorized to forward this status." });
    }

    const Message = require("../../models/kokohor/Message");
    const { canonicalRoomUuid, gateMessage } = require("../../utils/kokohor/contactGate");
    const io = req.app.get("io");

    const senderName = `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() || "Someone";
    const messageType = status.mediaType === "video" ? "video" : status.mediaType === "image" ? "image" : "text";
    const text = status.caption?.trim() || (messageType === "text" ? "Shared a status" : "");

    const results = [];
    for (const toUserId of toUserIds) {
      const roomUuid = canonicalRoomUuid(req.user._id, toUserId);
      const preview = text || `[${messageType}]`;
      const messageUuid = `status-fwd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      // eslint-disable-next-line no-await-in-loop
      const gate = await gateMessage({ roomUuid, senderId: req.user._id, receiverId: toUserId, preview });

      // eslint-disable-next-line no-await-in-loop
      const msg = await Message.create({
        roomUuid,
        message: text || "Shared a status",
        senderName,
        senderId: String(req.user._id),
        receiverId: String(toUserId),
        messageUuid,
        messageType,
        imageuri: messageType === "image" ? status.mediaUrl : "",
        videouri: messageType === "video" ? status.mediaUrl : "",
      });
      if (io) {
        io.to(roomUuid).emit("receive_message", { ...msg.toObject(), uuid: messageUuid });
      }
      results.push({ toUserId, roomUuid, messageId: msg._id, requestStatus: gate.status });
    }

    res.json({ message: "Forwarded", results });
  } catch (err) {
    console.error("[status.forward]", err);
    res.status(500).json({ message: "Failed to forward status" });
  }
};

/** POST /status/mute — body: { targetType: "user"|"family", targetId } */
exports.mute = async (req, res) => {
  try {
    const { targetType, targetId } = req.body;
    if (!["user", "family"].includes(targetType) || !targetId) {
      return res.status(400).json({ message: "targetType and targetId are required" });
    }
    const field = targetType === "user" ? "mutedStatusUsers" : "mutedStatusFamilies";
    await User.updateOne({ _id: req.user._id }, { $addToSet: { [field]: targetId } });
    res.json({ message: "Muted" });
  } catch (err) {
    console.error("[status.mute]", err);
    res.status(500).json({ message: "Failed to mute" });
  }
};

/** POST /status/unmute — body: { targetType: "user"|"family", targetId } */
exports.unmute = async (req, res) => {
  try {
    const { targetType, targetId } = req.body;
    if (!["user", "family"].includes(targetType) || !targetId) {
      return res.status(400).json({ message: "targetType and targetId are required" });
    }
    const field = targetType === "user" ? "mutedStatusUsers" : "mutedStatusFamilies";
    await User.updateOne({ _id: req.user._id }, { $pull: { [field]: targetId } });
    res.json({ message: "Unmuted" });
  } catch (err) {
    console.error("[status.unmute]", err);
    res.status(500).json({ message: "Failed to unmute" });
  }
};
