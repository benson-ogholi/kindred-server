const express = require("express");
const router = express.Router();
const PrivateNote = require("../../models/kokohor/PrivateNotes");
const SafetyNet = require("../../models/kokohor/SafetyNet");
const { protect } = require("../../middlewares/kokohor/authMiddleware");

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

// List active private notes strictly owned by req.user._id
router.get("/", protect, async (req, res) => {
  try {
    const notes = await PrivateNote.find({
      ownerId: req.user._id,
      deletedAt: null,
      $or: [{ purgeAfter: null }, { purgeAfter: { $gt: new Date() } }],
    })
      .populate("sourceFamilyId", "name title")
      .sort({ updatedAt: -1 });

    res.status(200).json(notes);
  } catch (error) {
    res
      .status(500)
      .json({ message: "Failed to load notes", error: error.message });
  }
});

// List trashed private notes strictly owned by req.user._id (90-day retention)
router.get("/trash", protect, async (req, res) => {
  try {
    const notes = await PrivateNote.find({
      ownerId: req.user._id,
      deletedAt: { $ne: null },
      $or: [{ purgeAfter: null }, { purgeAfter: { $gt: new Date() } }],
    })
      .populate("sourceFamilyId", "name title")
      .sort({ deletedAt: -1 });

    res.status(200).json(notes);
  } catch (error) {
    res
      .status(500)
      .json({ message: "Failed to load trashed notes", error: error.message });
  }
});

// Get single private note (strict owner check)
router.get("/:noteId", protect, async (req, res) => {
  try {
    const note = await PrivateNote.findById(req.params.noteId);
    if (!note || note.ownerId.toString() !== req.user._id.toString()) {
      return res.status(404).json({ message: "Note not found" });
    }
    res.status(200).json(note);
  } catch (error) {
    res
      .status(500)
      .json({ message: "Failed to fetch note", error: error.message });
  }
});

// Create a new private note or server draft owned by req.user._id
router.post("/", protect, async (req, res) => {
  try {
    const {
      title,
      body,
      imageUrls,
      audioUrls,
      videoUrls,
      isDraft,
      status,
      triggerDate,
    } = req.body;

    const draftFlag =
      typeof isDraft === "boolean" ? isDraft : status === "draft";
    const resolvedStatus = draftFlag
      ? "draft"
      : status === "saved"
        ? "saved"
        : "saved";
    const resolvedBody = typeof body === "string" ? body : "";

    if (!draftFlag && !resolvedBody.trim()) {
      return res.status(400).json({ message: "Note content is required" });
    }

    const note = await PrivateNote.create({
      ownerId: req.user._id,
      title:
        typeof title === "string" && title.trim()
          ? title.trim()
          : "Untitled Note",
      body: draftFlag ? resolvedBody : resolvedBody.trim(),
      imageUrls: Array.isArray(imageUrls) ? imageUrls : [],
      audioUrls: Array.isArray(audioUrls) ? audioUrls : [],
      videoUrls: Array.isArray(videoUrls) ? videoUrls : [],
      sourceType: "manual",
      isPrivateOnly: true,
      isDraft: draftFlag,
      status: resolvedStatus,
      ...(triggerDate ? { triggerDate } : {}),
    });

    res.status(201).json({ note });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Failed to create note", error: error.message });
  }
});

// Edit any field or draft state of a private note owned by req.user._id (including Safety Net notes)
router.put("/:noteId", protect, async (req, res) => {
  try {
    const note = await PrivateNote.findById(req.params.noteId);
    if (!note || note.ownerId.toString() !== req.user._id.toString()) {
      return res.status(404).json({ message: "Note not found" });
    }

    const updates = {};
    if (typeof req.body.title === "string") {
      updates.title = req.body.title.trim() || "Untitled Note";
    }
    if (typeof req.body.body === "string") {
      updates.body = req.body.body;
    }
    if (Array.isArray(req.body.imageUrls)) {
      updates.imageUrls = req.body.imageUrls;
    }
    if (Array.isArray(req.body.audioUrls)) {
      updates.audioUrls = req.body.audioUrls;
    }
    if (Array.isArray(req.body.videoUrls)) {
      updates.videoUrls = req.body.videoUrls;
    }
    if (req.body.triggerDate !== undefined) {
      updates.triggerDate = req.body.triggerDate;
    }
    if (typeof req.body.isDraft === "boolean") {
      updates.isDraft = req.body.isDraft;
      updates.status = req.body.isDraft ? "draft" : "saved";
    } else if (req.body.status === "draft" || req.body.status === "saved") {
      updates.status = req.body.status;
      updates.isDraft = req.body.status === "draft";
    }
    if (note.deletedAt) {
      updates.deletedAt = null;
      updates.purgeAfter = null;
    }

    const updatedNote = await PrivateNote.findByIdAndUpdate(
      req.params.noteId,
      { $set: updates },
      { new: true, runValidators: true },
    );

    // Keep linked Safety Net in sync when note is saved (not a draft)
    if (updatedNote.sourceSafetyNetId && !updatedNote.isDraft) {
      await SafetyNet.findOneAndUpdate(
        { _id: updatedNote.sourceSafetyNetId, createdBy: req.user._id },
        {
          $set: {
            title: updatedNote.title,
            description: updatedNote.body,
            imageUrls: updatedNote.imageUrls,
            audioUrls: updatedNote.audioUrls,
            videoUrls: updatedNote.videoUrls,
            ...(updatedNote.triggerDate
              ? { triggerDate: updatedNote.triggerDate }
              : {}),
          },
        },
      );
    }

    res.status(200).json({ note: updatedNote });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Failed to update note", error: error.message });
  }
});

// Restore note from 90-day Trash
router.post("/:noteId/restore", protect, async (req, res) => {
  try {
    const note = await PrivateNote.findById(req.params.noteId);
    if (!note || note.ownerId.toString() !== req.user._id.toString()) {
      return res.status(404).json({ message: "Note not found" });
    }

    const restored = await PrivateNote.findByIdAndUpdate(
      req.params.noteId,
      { $set: { deletedAt: null, purgeAfter: null } },
      { new: true },
    );

    res.status(200).json({ note: restored });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Failed to restore note", error: error.message });
  }
});

// Soft delete to 90-day Trash by default, or hard delete when permanent=true
router.delete("/:noteId", protect, async (req, res) => {
  try {
    const note = await PrivateNote.findById(req.params.noteId);
    if (!note || note.ownerId.toString() !== req.user._id.toString()) {
      return res.status(404).json({ message: "Note not found" });
    }

    const isPermanent =
      req.query.permanent === "true" ||
      req.query.hard === "true" ||
      req.body?.permanent === true;

    if (isPermanent) {
      await PrivateNote.findByIdAndDelete(req.params.noteId);
      return res.status(200).json({
        message: "Note permanently deleted",
        deletedId: req.params.noteId,
        permanent: true,
      });
    }

    const now = new Date();
    const purgeAfter = new Date(now.getTime() + NINETY_DAYS_MS);

    const trashed = await PrivateNote.findByIdAndUpdate(
      req.params.noteId,
      { $set: { deletedAt: now, purgeAfter } },
      { new: true },
    );

    res.status(200).json({
      message: "Note moved to Trash for 90 days",
      note: trashed,
      purgeAfter,
    });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Failed to delete note", error: error.message });
  }
});

module.exports = router;
