const express = require("express");
const router = express.Router();

const { protect } = require("../../middlewares/kokohor/authMiddleware");
const {
  isAuthorizedSender,
  requireAuthorizedSender,
} = require("../../utils/kokohor/authorizedSenders");

const UnifiedContent = require("../../models/kokohor/UnifiedContent");
const { FLAG_REASONS } = UnifiedContent;
const User = require("../../models/kokohor/User");
const Notification = require("../../models/kokohor/Notification");

/**
 * Flagging, the admin review queue, deleting any post, and suspending any
 * user.
 *
 * Authorization: every admin action here sits behind
 * `requireAuthorizedSender`, the same two-account list used by announcements
 * and the bot engine. The app hides these controls, but that is convenience
 * — this is the check that counts, and it rejects a valid token for any
 * other account.
 *
 * Flagging itself is open to any signed-in user: that is the point of it.
 */

/* ──────────────────────────── flagging (all) ──────────────────────────── */

/**
 * POST /api/v1/moderation/flag/:id
 * Flags a post for review. One flag per user per post — a repeat tap
 * updates the existing reason rather than inflating the count.
 */
router.post("/flag/:id", protect, async (req, res) => {
  try {
    const { reason = "other", notes = "" } = req.body || {};
    if (!FLAG_REASONS.includes(reason)) {
      return res.status(400).json({
        success: false,
        message: `reason must be one of: ${FLAG_REASONS.join(", ")}`,
      });
    }

    const content = await UnifiedContent.findById(req.params.id);
    if (!content) {
      return res.status(404).json({ success: false, message: "Post not found" });
    }

    // Flagging your own post is almost always a mis-tap.
    if (String(content.author) === String(req.user._id)) {
      return res.status(400).json({
        success: false,
        message: "You can't flag your own post.",
      });
    }

    const existing = (content.flags || []).find(
      (f) => String(f.user) === String(req.user._id)
    );

    if (existing) {
      existing.reason = reason;
      existing.notes = String(notes).slice(0, 500);
      existing.createdAt = new Date();
    } else {
      content.flags.push({
        user: req.user._id,
        reason,
        notes: String(notes).slice(0, 500),
        createdAt: new Date(),
      });
    }

    // Derived, never incremented blindly — so the count can't drift away
    // from the number of distinct reporters.
    content.flagCount = content.flags.length;
    content.isFlagged = content.flagCount > 0;
    // A new flag reopens a dismissed item for another look.
    if (content.moderation?.state === "dismissed" && !existing) {
      content.moderation.state = "pending";
    }
    await content.save();

    res.json({
      success: true,
      alreadyFlagged: Boolean(existing),
      flagCount: content.flagCount,
      message: existing
        ? "Thanks — your report has been updated."
        : "Thanks for reporting. Our team will review this post.",
    });
  } catch (err) {
    console.error("[moderation.flag]", err);
    res.status(500).json({ success: false, message: "Failed to flag post" });
  }
});

/**
 * DELETE /api/v1/moderation/flag/:id
 * Withdraws the caller's own flag.
 */
router.delete("/flag/:id", protect, async (req, res) => {
  try {
    const content = await UnifiedContent.findById(req.params.id);
    if (!content) {
      return res.status(404).json({ success: false, message: "Post not found" });
    }
    content.flags = (content.flags || []).filter(
      (f) => String(f.user) !== String(req.user._id)
    );
    content.flagCount = content.flags.length;
    content.isFlagged = content.flagCount > 0;
    await content.save();
    res.json({ success: true, flagCount: content.flagCount });
  } catch (err) {
    console.error("[moderation.unflag]", err);
    res.status(500).json({ success: false, message: "Failed to remove flag" });
  }
});

/**
 * GET /api/v1/moderation/permissions
 * Lets the app decide whether to render moderation UI at all.
 */
router.get("/permissions", protect, async (req, res) => {
  res.json({ success: true, canModerate: isAuthorizedSender(req.user?.email) });
});

/* ───────────────────── admin only, from here down ────────────────────── */

/**
 * GET /api/v1/moderation/flagged
 * The review queue, most-flagged first.
 */
router.get("/flagged", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(Number(req.query.limit) || 20, 50);
    const state = req.query.state || "pending";

    const filter = { isFlagged: true };
    if (state !== "all") filter["moderation.state"] = state;

    const [items, total] = await Promise.all([
      UnifiedContent.find(filter)
        .sort({ flagCount: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("author", "firstName lastName email profilePicture avatarConfig status")
        .populate("flags.user", "firstName lastName email")
        .lean(),
      UnifiedContent.countDocuments(filter),
    ]);

    res.json({
      success: true,
      page,
      limit,
      total,
      hasMore: page * limit < total,
      items: items.map((c) => ({
        _id: c._id,
        type: c.type,
        title: c.title || "",
        body: c.body || "",
        images: c.images || [],
        createdAt: c.createdAt,
        visibility: c.visibility,
        flagCount: c.flagCount || 0,
        moderation: c.moderation || { state: "pending" },
        author: c.author
          ? {
              _id: c.author._id,
              name: `${c.author.firstName || ""} ${c.author.lastName || ""}`.trim(),
              email: c.author.email,
              profilePicture: c.author.profilePicture || null,
              avatarConfig: c.author.avatarConfig || null,
              status: c.author.status || "active",
            }
          : null,
        flags: (c.flags || []).map((f) => ({
          reason: f.reason,
          notes: f.notes || "",
          createdAt: f.createdAt,
          reporter: f.user
            ? `${f.user.firstName || ""} ${f.user.lastName || ""}`.trim() ||
              f.user.email
            : "Unknown",
        })),
      })),
    });
  } catch (err) {
    console.error("[moderation.flagged]", err);
    res.status(500).json({ success: false, message: "Failed to load flagged posts" });
  }
});

/**
 * DELETE /api/v1/moderation/post/:id
 * Deletes ANY post — flagged or not, whoever wrote it.
 *
 * Also clears the references that would otherwise be left dangling: reposts
 * pointing at it, and notifications linking to it. Without this a deleted
 * post leaves reshares rendering an empty card.
 */
router.delete("/post/:id", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const content = await UnifiedContent.findById(req.params.id);
    if (!content) {
      return res.status(404).json({ success: false, message: "Post not found" });
    }

    const contentId = content._id;

    // Reposts of this item have nothing left to show, so they go too.
    const repostRes = await UnifiedContent.deleteMany({ repostOf: contentId });

    // Notifications pointing at it would navigate to a dead screen.
    let notificationsRemoved = 0;
    try {
      const notifRes = await Notification.deleteMany({ relatedId: contentId });
      notificationsRemoved = notifRes.deletedCount || 0;
    } catch (e) {
      // A notification cleanup failure must not block the deletion itself.
      console.error("[moderation.deletePost] notification cleanup:", e.message);
    }

    await UnifiedContent.deleteOne({ _id: contentId });

    const io = req.app.get("io");
    if (io) {
      // Payload shape must match the app's useFeedSocket handler, which
      // reads `_id` (plus the family ids it needs to drop the card from
      // the right lists) — not `contentId`.
      io.emit("kokohor:feed:deleted", {
        _id: String(contentId),
        family: content.family ? String(content.family) : undefined,
        familyGroupIds: (content.familyGroupIds || []).map(String),
      });
    }

    console.log(
      `[moderation] ${req.user.email} deleted post ${contentId} (+${repostRes.deletedCount || 0} reposts)`
    );

    res.json({
      success: true,
      deleted: String(contentId),
      repostsRemoved: repostRes.deletedCount || 0,
      notificationsRemoved,
    });
  } catch (err) {
    console.error("[moderation.deletePost]", err);
    res.status(500).json({ success: false, message: "Failed to delete post" });
  }
});

/**
 * PATCH /api/v1/moderation/post/:id/review
 * Marks a flagged post reviewed or dismissed without deleting it.
 */
router.patch(
  "/post/:id/review",
  protect,
  requireAuthorizedSender,
  async (req, res) => {
    try {
      const { state = "reviewed", note = "" } = req.body || {};
      if (!["reviewed", "dismissed", "pending"].includes(state)) {
        return res.status(400).json({
          success: false,
          message: "state must be reviewed, dismissed or pending",
        });
      }
      const content = await UnifiedContent.findById(req.params.id);
      if (!content) {
        return res.status(404).json({ success: false, message: "Post not found" });
      }
      content.moderation = {
        state,
        reviewedAt: new Date(),
        reviewedBy: req.user.email,
        note: String(note).slice(0, 500) || null,
      };
      // Dismissing clears the queue flag; the individual reports are kept
      // as a record of what was reported and judged fine.
      if (state === "dismissed") content.isFlagged = false;
      await content.save();
      res.json({ success: true, moderation: content.moderation });
    } catch (err) {
      console.error("[moderation.review]", err);
      res.status(500).json({ success: false, message: "Failed to update review" });
    }
  }
);

/* ─────────────────────────── user suspension ──────────────────────────── */

/**
 * POST /api/v1/moderation/users/:id/suspend
 * Suspends any account, optionally for a fixed number of days.
 *
 * Enforcement lives in `protect`, so the block takes effect on the
 * suspended user's very next request — no token revocation needed. Live
 * sockets are disconnected here so an open app doesn't keep receiving
 * real-time traffic until it happens to make an HTTP call.
 */
router.post(
  "/users/:id/suspend",
  protect,
  requireAuthorizedSender,
  async (req, res) => {
    try {
      const { reason = "", days = null } = req.body || {};
      const target = await User.findById(req.params.id);
      if (!target) {
        return res.status(404).json({ success: false, message: "User not found" });
      }

      // An admin suspending another admin (or themselves) would lock the
      // moderation tools, so it is refused outright.
      if (isAuthorizedSender(target.email)) {
        return res.status(400).json({
          success: false,
          message: "Admin accounts can't be suspended.",
        });
      }

      let until = null;
      if (days !== null && days !== undefined && days !== "") {
        const n = Number(days);
        if (!Number.isFinite(n) || n <= 0 || n > 3650) {
          return res.status(400).json({
            success: false,
            message: "days must be a positive number (max 3650), or omitted for indefinite",
          });
        }
        until = new Date(Date.now() + n * 24 * 60 * 60 * 1000);
      }

      target.status = "suspended";
      target.suspension = {
        reason: String(reason).slice(0, 500) || null,
        suspendedAt: new Date(),
        suspendedUntil: until,
        suspendedBy: req.user.email,
        liftedAt: null,
        liftedBy: null,
      };
      await target.save();

      // Cut live sockets so an already-open app stops receiving events.
      try {
        const io = req.app.get("io");
        if (io) {
          const room = `user:${target._id}`;
          io.to(room).emit("kokohor:account-suspended", {
            reason: target.suspension.reason,
            suspendedUntil: until,
          });
          const sockets = await io.in(room).fetchSockets();
          for (const s of sockets) s.disconnect(true);
        }
      } catch (e) {
        // The HTTP-level block is already in place; a socket that lingers
        // until its next reconnect is not worth failing the request over.
        console.error("[moderation.suspend] socket teardown:", e.message);
      }

      console.log(
        `[moderation] ${req.user.email} suspended ${target.email}${
          until ? ` until ${until.toISOString()}` : " indefinitely"
        }`
      );

      res.json({
        success: true,
        userId: String(target._id),
        status: target.status,
        suspension: target.suspension,
      });
    } catch (err) {
      console.error("[moderation.suspend]", err);
      res.status(500).json({ success: false, message: "Failed to suspend user" });
    }
  }
);

/**
 * POST /api/v1/moderation/users/:id/unsuspend
 */
router.post(
  "/users/:id/unsuspend",
  protect,
  requireAuthorizedSender,
  async (req, res) => {
    try {
      const target = await User.findById(req.params.id);
      if (!target) {
        return res.status(404).json({ success: false, message: "User not found" });
      }
      target.status = "active";
      target.suspension = {
        ...(target.suspension?.toObject?.() || target.suspension || {}),
        suspendedUntil: null,
        liftedAt: new Date(),
        liftedBy: req.user.email,
      };
      await target.save();

      console.log(`[moderation] ${req.user.email} reinstated ${target.email}`);
      res.json({ success: true, userId: String(target._id), status: target.status });
    } catch (err) {
      console.error("[moderation.unsuspend]", err);
      res.status(500).json({ success: false, message: "Failed to reinstate user" });
    }
  }
);

/**
 * GET /api/v1/moderation/users?query=&status=
 * Finds accounts to act on. Bots are excluded — they have their own tools.
 */
router.get("/users", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const { query = "", status } = req.query;
    const limit = Math.min(Number(req.query.limit) || 25, 50);

    const filter = { isBot: { $ne: true } };
    if (status && ["active", "suspended"].includes(status)) filter.status = status;
    if (query.trim()) {
      // Escaped so a user-supplied "." or "+" can't act as a regex.
      const safe = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const rx = new RegExp(safe, "i");
      filter.$or = [{ firstName: rx }, { lastName: rx }, { email: rx }];
    }

    const users = await User.find(filter)
      .select("firstName lastName email profilePicture avatarConfig status suspension createdAt")
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    res.json({
      success: true,
      users: users.map((u) => ({
        _id: u._id,
        name: `${u.firstName || ""} ${u.lastName || ""}`.trim(),
        email: u.email,
        profilePicture: u.profilePicture || null,
        avatarConfig: u.avatarConfig || null,
        status: u.status || "active",
        suspension: u.suspension || null,
      })),
    });
  } catch (err) {
    console.error("[moderation.users]", err);
    res.status(500).json({ success: false, message: "Failed to load users" });
  }
});

module.exports = router;
