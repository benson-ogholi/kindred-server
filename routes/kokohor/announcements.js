const express = require("express");
const router = express.Router();

const { protect } = require("../../middlewares/kokohor/authMiddleware");
const Announcement = require("../../models/kokohor/Announcement");
const {
  isAuthorizedSender,
  requireAuthorizedSender,
} = require("../../utils/kokohor/authorizedSenders");

const COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const TYPES = ["announcement", "warning", "info", "maintenance", "custom"];

/** Shape sent to the app — never leaks anything but what the banner needs. */
const serialize = (doc) => ({
  _id: doc._id,
  title: doc.title || "",
  message: doc.message,
  type: doc.type,
  customType: doc.customType || "",
  displayType: doc.type === "custom" && doc.customType ? doc.customType : doc.type,
  startDate: doc.startDate,
  deadline: doc.deadline,
  isClosable: doc.isClosable !== false,
  backgroundColor: doc.backgroundColor,
  textColor: doc.textColor,
  isActive: doc.isActive !== false,
  createdAt: doc.createdAt,
});

/**
 * Validates and normalizes a create/update body. Returns { error } or { data }.
 * Colors are checked against a hex pattern so a bad value can't be injected
 * straight into a style prop on the client.
 */
function parseBody(body, { partial = false } = {}) {
  const data = {};

  if (body.message !== undefined) {
    const message = String(body.message || "").trim();
    if (!message) return { error: "Message is required." };
    data.message = message;
  } else if (!partial) {
    return { error: "Message is required." };
  }

  if (body.title !== undefined) data.title = String(body.title || "").trim();

  if (body.type !== undefined) {
    if (!TYPES.includes(body.type)) {
      return { error: `Type must be one of: ${TYPES.join(", ")}.` };
    }
    data.type = body.type;
    if (body.type === "custom") {
      const label = String(body.customType || "").trim();
      if (!label) return { error: "A custom type needs a label." };
      data.customType = label;
    } else {
      data.customType = "";
    }
  }

  // Both dates are required on create, and whenever either is supplied we
  // re-check the ordering so an update can't leave deadline before start.
  const hasStart = body.startDate !== undefined;
  const hasEnd = body.deadline !== undefined;
  if (!partial || hasStart || hasEnd) {
    if (!partial && (!hasStart || !hasEnd)) {
      return { error: "Both a start date and a deadline are required." };
    }
    if (hasStart) {
      const start = new Date(body.startDate);
      if (Number.isNaN(start.getTime())) return { error: "Start date is invalid." };
      data.startDate = start;
    }
    if (hasEnd) {
      const end = new Date(body.deadline);
      if (Number.isNaN(end.getTime())) return { error: "Deadline is invalid." };
      data.deadline = end;
    }
  }

  if (body.isClosable !== undefined) data.isClosable = !!body.isClosable;
  if (body.isActive !== undefined) data.isActive = !!body.isActive;

  for (const key of ["backgroundColor", "textColor"]) {
    if (body[key] !== undefined) {
      const value = String(body[key] || "").trim();
      if (!COLOR_RE.test(value)) {
        return { error: `${key} must be a hex colour like #FFD000.` };
      }
      data[key] = value;
    }
  }

  return { data };
}

/**
 * GET /api/v1/announcements/active — the banner feed for every signed-in
 * user. Returns only announcements whose window covers right now.
 */
router.get("/active", protect, async (req, res) => {
  try {
    const now = new Date();
    const docs = await Announcement.find({
      isActive: true,
      startDate: { $lte: now },
      deadline: { $gte: now },
    })
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    res.json({
      success: true,
      announcements: docs.map(serialize),
      canManage: isAuthorizedSender(req.user?.email),
    });
  } catch (err) {
    console.error("[announcements/active]", err);
    res.status(500).json({ success: false, message: "Failed to load announcements" });
  }
});

/** GET / — full list for the managing screen (authorized senders only). */
router.get("/", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const docs = await Announcement.find().sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, announcements: docs.map(serialize) });
  } catch (err) {
    console.error("[announcements/list]", err);
    res.status(500).json({ success: false, message: "Failed to load announcements" });
  }
});

router.post("/", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const { error, data } = parseBody(req.body);
    if (error) return res.status(400).json({ success: false, message: error });
    if (data.deadline <= data.startDate) {
      return res
        .status(400)
        .json({ success: false, message: "The deadline must be after the start date." });
    }

    const doc = await Announcement.create({
      ...data,
      createdBy: req.user._id,
      createdByEmail: req.user.email,
    });
    res.status(201).json({ success: true, announcement: serialize(doc) });
  } catch (err) {
    console.error("[announcements/create]", err);
    res.status(500).json({ success: false, message: "Failed to create announcement" });
  }
});

router.patch("/:id", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const { error, data } = parseBody(req.body, { partial: true });
    if (error) return res.status(400).json({ success: false, message: error });

    const doc = await Announcement.findById(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Announcement not found" });

    Object.assign(doc, data);
    if (doc.deadline <= doc.startDate) {
      return res
        .status(400)
        .json({ success: false, message: "The deadline must be after the start date." });
    }
    await doc.save();

    res.json({ success: true, announcement: serialize(doc) });
  } catch (err) {
    console.error("[announcements/update]", err);
    res.status(500).json({ success: false, message: "Failed to update announcement" });
  }
});

router.delete("/:id", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const doc = await Announcement.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Announcement not found" });
    res.json({ success: true, message: "Announcement deleted" });
  } catch (err) {
    console.error("[announcements/delete]", err);
    res.status(500).json({ success: false, message: "Failed to delete announcement" });
  }
});

module.exports = router;
