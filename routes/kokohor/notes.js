const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const PrivateNote = require("../../models/kokohor/PrivateNotes");
const SafetyNet = require("../../models/kokohor/SafetyNet");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const { isFamilyMember } = require("../../middlewares/kokohor/familyAccess");
const {
  emitNote,
  emitVault,
  syncVaultFromNote,
  setLinkedNotesTrashed,
  deleteLinkedNotes,
} = require("../../utils/kokohor/noteVaultSync");

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
const FAMILY_FIELDS = "familyName familyType";

const isId = (v) => mongoose.isValidObjectId(v);
const io = (req) => req.app.get("io");

const isHttpUrl = (v) => typeof v === "string" && /^https?:\/\/\S+$/i.test(v.trim());
const cleanUrls = (list) => (Array.isArray(list) ? list.filter(isHttpUrl).map((u) => u.trim()) : []);
const cleanDocuments = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((d) => d && isHttpUrl(d.url))
    .map((d) => ({
      url: d.url.trim(),
      name: String(d.name || "").slice(0, 255),
      mimeType: String(d.mimeType || "").slice(0, 120),
      size: Number(d.size) > 0 ? Number(d.size) : 0,
      folder: String(d.folder || "").slice(0, 255),
    }));

const hasAttachments = (n) =>
  [n.imageUrls, n.audioUrls, n.videoUrls, n.documents].some((l) => Array.isArray(l) && l.length > 0);

/** Loads a note the caller owns, or answers 404 (never reveals other people's notes). */
async function loadOwnNote(req, res) {
  if (!isId(req.params.noteId)) {
    res.status(404).json({ message: "Note not found" });
    return null;
  }
  const note = await PrivateNote.findById(req.params.noteId);
  if (!note || String(note.ownerId) !== String(req.user._id)) {
    res.status(404).json({ message: "Note not found" });
    return null;
  }
  return note;
}

const populated = (query) =>
  query.populate("sourceFamilyId", FAMILY_FIELDS).populate("familyId", FAMILY_FIELDS);

// List active private notes strictly owned by req.user._id
router.get("/", protect, async (req, res) => {
  try {
    const notes = await populated(
      PrivateNote.find({
        ownerId: req.user._id,
        deletedAt: null,
        $or: [{ purgeAfter: null }, { purgeAfter: { $gt: new Date() } }],
      }),
    ).sort({ updatedAt: -1 });

    res.status(200).json(notes);
  } catch (error) {
    res.status(500).json({ message: "Failed to load notes", error: error.message });
  }
});

// List trashed private notes strictly owned by req.user._id (90-day retention)
router.get("/trash", protect, async (req, res) => {
  try {
    const notes = await populated(
      PrivateNote.find({
        ownerId: req.user._id,
        deletedAt: { $ne: null },
        $or: [{ purgeAfter: null }, { purgeAfter: { $gt: new Date() } }],
      }),
    ).sort({ deletedAt: -1 });

    res.status(200).json(notes);
  } catch (error) {
    res.status(500).json({ message: "Failed to load trashed notes", error: error.message });
  }
});

// Get single private note (strict owner check)
router.get("/:noteId", protect, async (req, res) => {
  try {
    const note = await loadOwnNote(req, res);
    if (!note) return;
    res.status(200).json(note);
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch note", error: error.message });
  }
});

// Create a new private note or server draft owned by req.user._id
router.post("/", protect, async (req, res) => {
  try {
    const { title, body, isDraft, status, triggerDate, clientId, familyId } = req.body;

    const draftFlag = typeof isDraft === "boolean" ? isDraft : status === "draft";
    const resolvedBody = typeof body === "string" ? body : "";
    const media = {
      imageUrls: cleanUrls(req.body.imageUrls),
      audioUrls: cleanUrls(req.body.audioUrls),
      videoUrls: cleanUrls(req.body.videoUrls),
      documents: cleanDocuments(req.body.documents),
    };

    // A note may be only attachments (a recording, a folder of documents).
    if (!draftFlag && !resolvedBody.trim() && !hasAttachments(media)) {
      return res.status(400).json({ message: "Write something or attach a file before saving." });
    }

    const cleanClientId = typeof clientId === "string" && clientId.trim() ? clientId.trim().slice(0, 80) : null;

    // Retried create (offline queue, double tap): return the note we already saved.
    if (cleanClientId) {
      const existing = await PrivateNote.findOne({ ownerId: req.user._id, clientId: cleanClientId });
      if (existing) return res.status(200).json({ note: existing, duplicate: true });
    }

    let noteFamily = null;
    if (familyId && isId(familyId) && (await isFamilyMember(req.user._id, familyId))) {
      noteFamily = familyId;
    }

    const doc = {
      ownerId: req.user._id,
      title: typeof title === "string" && title.trim() ? title.trim() : "Untitled Note",
      body: draftFlag ? resolvedBody : resolvedBody.trim(),
      ...media,
      sourceType: "manual",
      isPrivateOnly: true,
      isDraft: draftFlag,
      status: draftFlag ? "draft" : "saved",
      familyId: noteFamily,
      clientId: cleanClientId,
      ...(triggerDate ? { triggerDate } : {}),
    };

    let note;
    try {
      note = await PrivateNote.create(doc);
    } catch (err) {
      if (err?.code === 11000 && cleanClientId) {
        note = await PrivateNote.findOne({ ownerId: req.user._id, clientId: cleanClientId });
        if (note) return res.status(200).json({ note, duplicate: true });
      }
      throw err;
    }

    emitNote(io(req), req.user._id, { action: "upsert", note });
    res.status(201).json({ note });
  } catch (error) {
    res.status(500).json({ message: "Failed to create note", error: error.message });
  }
});

// Edit any field or draft state of a private note owned by req.user._id
router.put("/:noteId", protect, async (req, res) => {
  try {
    const note = await loadOwnNote(req, res);
    if (!note) return;

    // A note locked to a Safety Net that has opened (or a recipient's copy)
    // is a record of what was delivered: it can be read and removed from
    // your own notes, but not rewritten.
    if (note.locked) {
      return res.status(423).json({
        message:
          note.safetyNetRole === "recipient"
            ? "This note was delivered by a Safety Net and can't be edited."
            : "This note is locked to its Safety Net and can't be edited.",
        note,
      });
    }

    // Optimistic concurrency: the app sends the `updatedAt` it last saw.
    // If the note changed somewhere else since then (another device, or its
    // Safety Net was edited), don't overwrite — hand back the newer copy.
    const base = req.body.baseUpdatedAt ? new Date(req.body.baseUpdatedAt).getTime() : NaN;
    if (!Number.isNaN(base) && Math.abs(new Date(note.updatedAt).getTime() - base) > 1 && req.body.force !== true) {
      return res.status(409).json({
        message: "This note was changed somewhere else. Review the latest version before saving.",
        note,
      });
    }

    const updates = {};
    if (typeof req.body.title === "string") updates.title = req.body.title.trim() || "Untitled Note";
    if (typeof req.body.body === "string") updates.body = req.body.body;
    if (Array.isArray(req.body.imageUrls)) updates.imageUrls = cleanUrls(req.body.imageUrls);
    if (Array.isArray(req.body.audioUrls)) updates.audioUrls = cleanUrls(req.body.audioUrls);
    if (Array.isArray(req.body.videoUrls)) updates.videoUrls = cleanUrls(req.body.videoUrls);
    if (Array.isArray(req.body.documents)) updates.documents = cleanDocuments(req.body.documents);
    if (req.body.triggerDate !== undefined) updates.triggerDate = req.body.triggerDate;

    if (typeof req.body.isDraft === "boolean") {
      updates.isDraft = req.body.isDraft;
      updates.status = req.body.isDraft ? "draft" : "saved";
    } else if (req.body.status === "draft" || req.body.status === "saved") {
      updates.status = req.body.status;
      updates.isDraft = req.body.status === "draft";
    }
    // A note linked to a vault is never a draft: an autosave must not
    // detach it from the vault it mirrors.
    if (note.sourceSafetyNetId) {
      updates.isDraft = false;
      updates.status = "saved";
    }

    // Editing does NOT restore a trashed note (it used to, silently): use
    // POST /:noteId/restore for that.
    if (note.deletedAt) {
      return res.status(409).json({ message: "Restore this note from Trash before editing it.", note });
    }

    const updatedNote = await PrivateNote.findByIdAndUpdate(
      note._id,
      { $set: updates },
      { new: true, runValidators: true },
    );

    // Keep the linked Safety Net in step with the author's note.
    let safetyNet = null;
    try {
      safetyNet = await syncVaultFromNote(io(req), updatedNote);
    } catch (err) {
      console.error("[notes] vault sync failed:", err.message);
    }

    emitNote(io(req), req.user._id, { action: "upsert", note: updatedNote });
    res.status(200).json({ note: updatedNote, safetyNet });
  } catch (error) {
    res.status(500).json({ message: "Failed to update note", error: error.message });
  }
});

/** The vault a note mirrors, when the caller is that vault's author. */
async function ownVaultFor(note) {
  if (!note.sourceSafetyNetId || note.safetyNetRole === "recipient") return null;
  return SafetyNet.findOne({ _id: note.sourceSafetyNetId, createdBy: note.ownerId });
}

// Restore note from 90-day Trash (and its Safety Net with it)
router.post("/:noteId/restore", protect, async (req, res) => {
  try {
    const note = await loadOwnNote(req, res);
    if (!note) return;

    const net = await ownVaultFor(note);
    if (net) {
      net.deletedAt = null;
      net.purgeAfter = null;
      await net.save();
      await setLinkedNotesTrashed(io(req), net, { deletedAt: null, purgeAfter: null });
      emitVault(io(req), [net.createdBy], {
        action: "upsert",
        safetyNetId: String(net._id),
        familyId: String(net.family),
      });
    }

    const restored = await PrivateNote.findByIdAndUpdate(
      note._id,
      { $set: { deletedAt: null, purgeAfter: null } },
      { new: true },
    );

    emitNote(io(req), req.user._id, { action: "upsert", note: restored });
    res.status(200).json({ note: restored });
  } catch (error) {
    res.status(500).json({ message: "Failed to restore note", error: error.message });
  }
});

// Soft delete to 90-day Trash by default, or hard delete when permanent=true
router.delete("/:noteId", protect, async (req, res) => {
  try {
    const note = await loadOwnNote(req, res);
    if (!note) return;

    const isPermanent =
      req.query.permanent === "true" || req.query.hard === "true" || req.body?.permanent === true;

    const net = await ownVaultFor(note);

    // The author's note IS the vault's content. For a vault other people are
    // waiting on, removing it has to be a deliberate Safety Net action, not
    // a side effect of tidying notes.
    if (net && !net.shareToMe && net.status === "PENDING" && !net.deletedAt) {
      return res.status(409).json({
        code: "LOCKED_TO_SAFETY_NET",
        message:
          "This note is locked to a Safety Net that hasn't opened yet. Delete the Safety Net to remove it.",
        safetyNetId: String(net._id),
        familyId: String(net.family),
      });
    }

    const now = new Date();
    const purgeAfter = new Date(now.getTime() + NINETY_DAYS_MS);

    // A personal vault (only ever visible to its author) goes wherever its note goes.
    if (net && net.shareToMe) {
      if (isPermanent) {
        await SafetyNet.deleteOne({ _id: net._id });
        await deleteLinkedNotes(io(req), net);
        emitVault(io(req), [net.createdBy], {
          action: "delete",
          safetyNetId: String(net._id),
          familyId: String(net.family),
        });
        return res.status(200).json({
          message: "Note permanently deleted",
          deletedId: req.params.noteId,
          permanent: true,
        });
      }
      net.deletedAt = now;
      net.purgeAfter = purgeAfter;
      await net.save();
      emitVault(io(req), [net.createdBy], {
        action: "upsert",
        safetyNetId: String(net._id),
        familyId: String(net.family),
      });
    }

    if (isPermanent) {
      await PrivateNote.findByIdAndDelete(note._id);
      emitNote(io(req), req.user._id, { action: "delete", noteId: String(note._id) });
      return res.status(200).json({
        message: "Note permanently deleted",
        deletedId: req.params.noteId,
        permanent: true,
      });
    }

    const trashed = await PrivateNote.findByIdAndUpdate(
      note._id,
      { $set: { deletedAt: now, purgeAfter } },
      { new: true },
    );

    emitNote(io(req), req.user._id, { action: "upsert", note: trashed });
    res.status(200).json({
      message: "Note moved to Trash for 90 days",
      note: trashed,
      purgeAfter,
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to delete note", error: error.message });
  }
});

module.exports = router;
