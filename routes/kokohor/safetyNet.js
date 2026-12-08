const express = require("express");
const router = express.Router();
const SafetyNet = require("../../models/kokohor/SafetyNet");
const PrivateNote = require("../../models/kokohor/PrivateNotes");
const Family = require("../../models/kokohor/Family");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const { uploadToBackblaze } = require("../../utils/uploadToBackblaze");
const multer = require("multer");
const { removeFamilyActivity } = require("../../utils/kokohor/familyActivity");
const {
  emitVault,
  syncCreatorNote,
  setLinkedNotesTrashed,
  deleteLinkedNotes,
} = require("../../utils/kokohor/noteVaultSync");

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

// Files normally reach Backblaze straight from the app (POST
// /api/v1/uploads/direct) and arrive here as URLs, so there is no size cap
// on that path. Multipart is still accepted for older app builds; that path
// buffers in memory, hence the (configurable) ceiling.
const LEGACY_MULTIPART_MB = Number(process.env.UPLOAD_MAX_MB) || 200;
const storage = multer.memoryStorage();
const multerUpload = multer({
  storage,
  limits: { fileSize: LEGACY_MULTIPART_MB * 1024 * 1024 },
});
const MEDIA_FIELDS = [
  { name: "images", maxCount: 50 },
  { name: "audios", maxCount: 50 },
  { name: "videos", maxCount: 20 },
  { name: "documents", maxCount: 200 },
];
// multer errors become a readable 4xx instead of a bare 500.
const upload = {
  fields: () => (req, res, next) =>
    multerUpload.fields(MEDIA_FIELDS)(req, res, (err) => {
      if (!err) return next();
      const message =
        err.code === "LIMIT_FILE_SIZE"
          ? `One of the files is larger than ${LEGACY_MULTIPART_MB} MB. Update the app to upload files of any size.`
          : err.code === "LIMIT_UNEXPECTED_FILE" || err.code === "LIMIT_FILE_COUNT"
            ? "Too many files in one go. Please add them in smaller batches."
            : `Upload failed: ${err.message}`;
      res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ message });
    }),
};

const isHttpUrl = (v) => typeof v === "string" && /^https?:\/\/\S+$/i.test(v.trim());
const parseJsonArray = (raw) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
};
const parseUrls = (raw) => parseJsonArray(raw).filter(isHttpUrl).map((u) => u.trim());
const parseDocuments = (raw) =>
  parseJsonArray(raw)
    .filter((d) => d && isHttpUrl(d.url))
    .map((d) => ({
      url: d.url.trim(),
      name: String(d.name || "").slice(0, 255),
      mimeType: String(d.mimeType || "").slice(0, 120),
      size: Number(d.size) > 0 ? Number(d.size) : 0,
      folder: String(d.folder || "").slice(0, 255),
    }));

const io = (req) => req.app.get("io");
const audienceOf = (net) => [net.createdBy, ...(net.assignedUsers || [])];
const vaultEvent = (net, action = "upsert") => ({
  action,
  safetyNetId: String(net._id),
  familyId: String(net.family?._id || net.family),
});

const parseBoolean = (val, fallback = false) => {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return fallback;
};

const parseAssignedUsers = (raw, fallback = []) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }
  return fallback;
};

const isUserOwner = (family, userId) => {
  if (!family) return false;
  const owners = Array.isArray(family.owner)
    ? family.owner
    : family.owner
      ? [family.owner]
      : [];
  return owners.some((o) => {
    const id = o._id ? o._id.toString() : o.toString();
    return id === userId.toString();
  });
};

const hasFamilyAccess = (family, userId) => {
  if (!family) return false;
  return (
    isUserOwner(family, userId) ||
    family.members.some((m) => m.toString() === userId.toString())
  );
};

// ---------------------------------------------------------
// 1. CREATE SAFETY NET (with optional shareToMe -> PrivateNote)
// ---------------------------------------------------------
router.post(
  "/:familyId",
  protect,
  upload.fields(),
  async (req, res) => {
    try {
      const { familyId } = req.params;
      const {
        title,
        description,
        triggerDate,
        assignedUsers,
        isEditable,
        shareToMe,
      } = req.body;

      const family = await Family.findById(familyId);
      if (!family || !hasFamilyAccess(family, req.user._id.toString())) {
        return res
          .status(403)
          .json({ message: "You're not a member of this family." });
      }
      // These used to come back as a misleading 403 "Unauthorized".
      if (!title || !String(title).trim()) {
        return res.status(400).json({ message: "Give this Safety Net a title." });
      }
      if (!description || !String(description).trim()) {
        return res.status(400).json({ message: "Write the message this Safety Net should deliver." });
      }
      if (!triggerDate || Number.isNaN(new Date(triggerDate).getTime())) {
        return res.status(400).json({ message: "Choose when this Safety Net should open." });
      }

      const processFiles = async (files, folder) => {
        if (!files || files.length === 0) return [];
        return Promise.all(
          files.map((file) =>
            uploadToBackblaze(file.buffer, file.originalname, folder, file.mimetype),
          ),
        );
      };

      const [upImages, upAudios, upVideos] = await Promise.all([
        processFiles(req.files?.["images"], "safety-nets/images"),
        processFiles(req.files?.["audios"], "safety-nets/audios"),
        processFiles(req.files?.["videos"], "safety-nets/videos"),
      ]);
      const docFiles = req.files?.["documents"] || [];
      const upDocUrls = await processFiles(docFiles, "safety-nets/documents");

      // Already-uploaded files (direct to storage) arrive as URLs.
      const imageUrls = [...parseUrls(req.body.imageUrls), ...upImages];
      const audioUrls = [...parseUrls(req.body.audioUrls), ...upAudios];
      const videoUrls = [...parseUrls(req.body.videoUrls), ...upVideos];
      const documents = [
        ...parseDocuments(req.body.documents),
        ...upDocUrls.map((url, i) => ({
          url,
          name: docFiles[i].originalname,
          mimeType: docFiles[i].mimetype,
          size: docFiles[i].size,
          folder: "",
        })),
      ];

      const shareToMeBool = parseBoolean(shareToMe, false);
      const parsedAssigned = shareToMeBool
        ? []
        : parseAssignedUsers(assignedUsers, []);

      const safetyNet = await SafetyNet.create({
        family: familyId,
        createdBy: req.user._id,
        title,
        description,
        imageUrls,
        audioUrls,
        videoUrls,
        documents,
        assignedUsers: parsedAssigned,
        triggerDate,
        isEditable: parseBoolean(isEditable, true),
        shareToMe: shareToMeBool,
      });

      // Only a personal vault ("save to my notes") lives in Personal Notes.
      // A family vault stays in Safety Net; the two features only share the
      // passcode lock.
      let privateNote = null;
      try {
        privateNote = await syncCreatorNote(io(req), safetyNet);
      } catch (err) {
        console.error("[safetyNet] note sync failed:", err.message);
      }
      emitVault(io(req), [req.user._id], vaultEvent(safetyNet));

      // Nothing is posted to the family chat for a vault, ever: a Safety
      // Net is between its author and the people it is assigned to, and
      // they are told personally when it opens (cron/safetyNetCrons.js).

      res.status(201).json({
        message: shareToMeBool
          ? "Safety Net saved privately to your Notes"
          : "Safety Net created",
        safetyNet,
        privateNote,
      });
    } catch (error) {
      console.error("[CREATE SAFETY NET ERROR]:", error.message);
      const status = error.name === "ValidationError" || error.name === "CastError" ? 400 : 500;
      res.status(status).json({ message: error.message });
    }
  },
);

// ---------------------------------------------------------
// 2. EDIT / UPDATE SAFETY NET (Full owner edit allowed)
// ---------------------------------------------------------
router.put(
  "/:id",
  protect,
  upload.fields(),
  async (req, res) => {
    try {
      const net = await SafetyNet.findById(req.params.id);
      if (!net) {
        return res.status(404).json({ message: "Safety net not found" });
      }

      const isOwner = net.createdBy.toString() === req.user._id.toString();
      if (!isOwner) {
        return res
          .status(403)
          .json({ message: "Only the creator can edit this" });
      }
      if (net.status === "RELEASED") {
        return res.status(423).json({
          message: "This Safety Net has already opened and can't be changed.",
        });
      }

      const processFiles = async (files, folder) => {
        if (!files || files.length === 0) return [];
        return Promise.all(
          files.map((file) =>
            uploadToBackblaze(file.buffer, file.originalname, folder, file.mimetype),
          ),
        );
      };

      const [newImages, newAudios, newVideos] = await Promise.all([
        processFiles(req.files?.["images"], "safety-nets/images"),
        processFiles(req.files?.["audios"], "safety-nets/audios"),
        processFiles(req.files?.["videos"], "safety-nets/videos"),
      ]);
      const docFiles = req.files?.["documents"] || [];
      const newDocUrls = await processFiles(docFiles, "safety-nets/documents");
      const newDocs = newDocUrls.map((url, i) => ({
        url,
        name: docFiles[i].originalname,
        mimeType: docFiles[i].mimetype,
        size: docFiles[i].size,
        folder: "",
      }));

      const updateFields = {};
      if (typeof req.body.title === "string") {
        updateFields.title = req.body.title.trim();
      }
      if (typeof req.body.description === "string") {
        updateFields.description = req.body.description.trim();
      }
      if (req.body.triggerDate) {
        updateFields.triggerDate = req.body.triggerDate;
      }
      if (req.body.status) {
        updateFields.status = req.body.status;
      }
      if (req.body.isEditable !== undefined) {
        updateFields.isEditable = parseBoolean(
          req.body.isEditable,
          net.isEditable,
        );
      }

      const nextShareToMe =
        req.body.shareToMe !== undefined
          ? parseBoolean(req.body.shareToMe, net.shareToMe)
          : net.shareToMe;
      updateFields.shareToMe = nextShareToMe;

      if (nextShareToMe) {
        updateFields.assignedUsers = [];
      } else if (req.body.assignedUsers !== undefined) {
        updateFields.assignedUsers = parseAssignedUsers(
          req.body.assignedUsers,
          net.assignedUsers,
        );
      }

      // Support replacing or appending media lists cleanly
      if (typeof req.body.existingImageUrls === "string") {
        updateFields.imageUrls = [
          ...parseAssignedUsers(req.body.existingImageUrls, []),
          ...newImages,
        ];
      } else if (newImages.length > 0) {
        updateFields.imageUrls = [...(net.imageUrls || []), ...newImages];
      }

      if (typeof req.body.existingAudioUrls === "string") {
        updateFields.audioUrls = [
          ...parseAssignedUsers(req.body.existingAudioUrls, []),
          ...newAudios,
        ];
      } else if (newAudios.length > 0) {
        updateFields.audioUrls = [...(net.audioUrls || []), ...newAudios];
      }

      if (typeof req.body.existingVideoUrls === "string") {
        updateFields.videoUrls = [
          ...parseAssignedUsers(req.body.existingVideoUrls, []),
          ...newVideos,
        ];
      } else if (newVideos.length > 0) {
        updateFields.videoUrls = [...(net.videoUrls || []), ...newVideos];
      }

      // `documents` (JSON) is the full list the client wants to keep.
      if (req.body.documents !== undefined) {
        updateFields.documents = [...parseDocuments(req.body.documents), ...newDocs];
      } else if (newDocs.length > 0) {
        updateFields.documents = [...(net.documents || []), ...newDocs];
      }

      // If restored from trash while editing, clear trash markers
      if (net.deletedAt && !parseBoolean(req.body.keepTrashed, false)) {
        updateFields.deletedAt = null;
        updateFields.purgeAfter = null;
      }

      const updatedNet = await SafetyNet.findByIdAndUpdate(
        req.params.id,
        { $set: updateFields },
        { new: true, runValidators: true },
      );

      let privateNote = null;
      try {
        privateNote = await syncCreatorNote(io(req), updatedNet);
      } catch (err) {
        console.error("[safetyNet] note sync failed:", err.message);
      }
      emitVault(io(req), audienceOf(updatedNet), vaultEvent(updatedNet));

      res.status(200).json({
        message: "Updated successfully",
        safetyNet: updatedNet,
        privateNote,
      });
    } catch (error) {
      res.status(500).json({ message: "Update failed", error: error.message });
    }
  },
);

// ---------------------------------------------------------
// 3. GET ALL SAFETY NETS FOR A FAMILY (Excludes trashed & hidden items)
// ---------------------------------------------------------
router.get("/family/:familyId", protect, async (req, res) => {
  const userId = req.user._id;
  const { familyId } = req.params;
  const now = new Date();

  try {
    await SafetyNet.updateMany(
      {
        family: familyId,
        shareToMe: { $ne: true },
        assignedUsers: userId,
        status: "RELEASED",
        isRead: { $ne: userId },
      },
      { $addToSet: { isRead: userId } },
    );

    const family = await Family.findById(familyId).select("owner members");
    if (!family || !hasFamilyAccess(family, userId.toString())) {
      return res.status(403).json({ message: "Unauthorized access to family" });
    }

    const nets = await SafetyNet.find({
      family: familyId,
      deletedAt: null,
      hiddenFor: { $ne: userId },
      $or: [
        { createdBy: userId },
        {
          shareToMe: { $ne: true },
          triggerDate: { $lte: now },
          assignedUsers: userId,
        },
      ],
    })
      .populate("createdBy", "firstName lastName email profilePicture")
      .populate("assignedUsers", "firstName lastName email profilePicture")
      .sort({ createdAt: -1 });

    res.status(200).json(nets);
  } catch (error) {
    console.error("[GET ALL SAFETY NETS ERROR]:", error.message);
    res.status(500).json({ message: "Error fetching safety nets" });
  }
});

// ---------------------------------------------------------
// 4. GET TRASHED SAFETY NETS FOR CURRENT USER (90-day retention)
// ---------------------------------------------------------
router.get("/trash/me", protect, async (req, res) => {
  try {
    const userId = req.user._id;
    const trashedNets = await SafetyNet.find({
      createdBy: userId,
      deletedAt: { $ne: null },
      $or: [{ purgeAfter: null }, { purgeAfter: { $gt: new Date() } }],
    })
      .populate("createdBy", "firstName lastName email profilePicture")
      .sort({ deletedAt: -1 });

    res.status(200).json(trashedNets);
  } catch (error) {
    res.status(500).json({ message: "Error fetching trashed safety nets" });
  }
});

// ---------------------------------------------------------
// 5. GET SINGLE SAFETY NET BY ID (Strict owner guard on shareToMe)
// ---------------------------------------------------------
router.get("/:id", protect, async (req, res) => {
  const userId = req.user._id.toString();
  const now = new Date();

  try {
    const net = await SafetyNet.findById(req.params.id)
      .populate("createdBy", "firstName lastName email avatar")
      .populate("assignedUsers", "firstName lastName email avatar");

    if (!net || net.hiddenFor?.includes(userId)) {
      return res.status(404).json({ message: "Safety net not found" });
    }

    const isCreator = net.createdBy._id.toString() === userId;

    // Personal shareToMe safety nets are strictly owner-only
    if (net.shareToMe && !isCreator) {
      return res.status(404).json({ message: "Safety net not found" });
    }

    const isAssigned = net.assignedUsers.some(
      (u) => u._id.toString() === userId,
    );
    const isTriggered = new Date(net.triggerDate) <= now;

    if (!isCreator && !isAssigned) {
      return res.status(403).json({ message: "Unauthorized access" });
    }

    if (!isCreator && !isTriggered) {
      return res.status(403).json({
        message: "This vault is sealed until the trigger date.",
        unlockDate: net.triggerDate,
      });
    }

    res.status(200).json({
      ...net.toObject(),
      isLocked: false,
    });
  } catch (error) {
    console.error("[GET SINGLE SAFETY NET ERROR]:", error.message);
    res.status(500).json({ message: "Error fetching safety net details" });
  }
});

// ---------------------------------------------------------
// 6. RESTORE SAFETY NET FROM 90-DAY TRASH
// ---------------------------------------------------------
router.post("/:id/restore", protect, async (req, res) => {
  try {
    const net = await SafetyNet.findById(req.params.id);
    if (!net) {
      return res.status(404).json({ message: "Safety net not found" });
    }

    const isCreator = net.createdBy.toString() === req.user._id.toString();
    if (!isCreator) {
      return res
        .status(403)
        .json({ message: "Only the creator can restore this Safety Net" });
    }

    const restored = await SafetyNet.findByIdAndUpdate(
      req.params.id,
      {
        $set: { deletedAt: null, purgeAfter: null },
        $pull: { hiddenFor: req.user._id },
      },
      { new: true },
    );

    await setLinkedNotesTrashed(io(req), restored, { deletedAt: null, purgeAfter: null });
    await syncCreatorNote(io(req), restored);
    emitVault(io(req), audienceOf(restored), vaultEvent(restored));

    res.status(200).json({
      message: "Safety Net restored",
      safetyNet: restored,
    });
  } catch (error) {
    res.status(500).json({ message: "Restore failed", error: error.message });
  }
});

// ---------------------------------------------------------
// 7. SOFT DELETE (90-DAY TRASH) OR HARD DELETE (?permanent=true)
// ---------------------------------------------------------
router.delete("/:id", protect, async (req, res) => {
  try {
    const net = await SafetyNet.findById(req.params.id);
    if (!net) {
      return res.status(404).json({ message: "Safety net not found" });
    }

    const userId = req.user._id;
    const isCreator = net.createdBy.toString() === userId.toString();
    const isPermanent =
      req.query.permanent === "true" ||
      req.query.hard === "true" ||
      req.body?.permanent === true;

    if (net.shareToMe && !isCreator) {
      return res.status(404).json({ message: "Safety net not found" });
    }

    if (isPermanent) {
      if (!isCreator) {
        return res.status(403).json({
          message: "Only the creator can permanently delete this Safety Net",
        });
      }

      await deleteLinkedNotes(io(req), net);
      await SafetyNet.findByIdAndDelete(req.params.id);
      removeFamilyActivity(io(req), net._id);
      emitVault(io(req), audienceOf(net), vaultEvent(net, "delete"));
      return res.status(200).json({
        message: "Safety Net permanently deleted",
        deletedId: req.params.id,
        permanent: true,
      });
    }

    const family = await Family.findById(net.family);
    const isAssigned = net.assignedUsers.some(
      (u) => u.toString() === userId.toString(),
    );
    const isOwner = family ? isUserOwner(family, userId) : false;

    if (!isCreator && !isAssigned && !isOwner) {
      return res.status(403).json({ message: "Unauthorized action" });
    }

    if (isCreator) {
      const now = new Date();
      const purgeAfter = new Date(now.getTime() + NINETY_DAYS_MS);

      const trashed = await SafetyNet.findByIdAndUpdate(
        req.params.id,
        {
          $set: { deletedAt: now, purgeAfter },
        },
        { new: true },
      );

      await setLinkedNotesTrashed(io(req), trashed, { deletedAt: now, purgeAfter });
      emitVault(io(req), audienceOf(trashed), vaultEvent(trashed));

      return res.status(200).json({
        message: "Moved to Trash for 90 days",
        safetyNet: trashed,
        purgeAfter,
      });
    }

    await SafetyNet.findByIdAndUpdate(req.params.id, {
      $addToSet: { hiddenFor: userId },
    });
    // ...and the copy that was locked into their Personal Notes goes to Trash.
    const copy = await PrivateNote.findOneAndUpdate(
      { ownerId: userId, sourceSafetyNetId: net._id, deletedAt: null },
      { $set: { deletedAt: new Date(), purgeAfter: new Date(Date.now() + NINETY_DAYS_MS) } },
      { new: true },
    );
    if (copy) req.app.get("io")?.to(`user:${userId}`).emit("kokohor:notes:changed", { action: "upsert", note: copy });
    emitVault(io(req), [userId], vaultEvent(net, "delete"));

    res.status(200).json({ message: "Safety Net removed from your view" });
  } catch (error) {
    res.status(500).json({ message: "Deletion failed", error: error.message });
  }
});

// ---------------------------------------------------------
// 8. GET VAULTS ASSIGNED TO ME (Excludes shareToMe & trashed)
// ---------------------------------------------------------
router.get("/assigned/:familyId", protect, async (req, res) => {
  try {
    const { familyId } = req.params;
    const now = new Date();

    const vaults = await SafetyNet.find({
      family: familyId,
      shareToMe: { $ne: true },
      assignedUsers: req.user._id,
      deletedAt: null,
      hiddenFor: { $ne: req.user._id },
      triggerDate: { $lte: now },
    })
      .populate("createdBy", "firstName lastName")
      .sort({ triggerDate: 1 });

    res.status(200).json(vaults);
  } catch (error) {
    console.error("Fetch Vaults Error:", error);
    res.status(500).json({ message: "Error fetching assigned vaults" });
  }
});

module.exports = router;
