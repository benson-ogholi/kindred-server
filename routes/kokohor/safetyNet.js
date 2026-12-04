const express = require("express");
const router = express.Router();
const SafetyNet = require("../../models/kokohor/SafetyNet");
const PrivateNote = require("../../models/kokohor/PrivateNotes");
const Family = require("../../models/kokohor/Family");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const { uploadToBackblaze } = require("../../utils/uploadToBackblaze");
const multer = require("multer");
const { postFamilyActivity } = require("../../utils/kokohor/familyActivity");

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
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

const syncPrivateNoteFromSafetyNet = async (userId, safetyNet, familyId) => {
  if (!safetyNet.shareToMe) {
    return null;
  }

  return PrivateNote.findOneAndUpdate(
    { ownerId: userId, sourceSafetyNetId: safetyNet._id },
    {
      $set: {
        ownerId: userId,
        title: safetyNet.title,
        body: safetyNet.description,
        imageUrls: safetyNet.imageUrls || [],
        audioUrls: safetyNet.audioUrls || [],
        videoUrls: safetyNet.videoUrls || [],
        sourceType: "safety_net",
        sourceSafetyNetId: safetyNet._id,
        sourceFamilyId: familyId || safetyNet.family,
        triggerDate: safetyNet.triggerDate,
        isPrivateOnly: true,
        deletedAt: null,
        purgeAfter: null,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
};

// ---------------------------------------------------------
// 1. CREATE SAFETY NET (with optional shareToMe -> PrivateNote)
// ---------------------------------------------------------
router.post(
  "/:familyId",
  protect,
  upload.fields([
    { name: "images", maxCount: 5 },
    { name: "audios", maxCount: 5 },
    { name: "videos", maxCount: 2 },
  ]),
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
      if (
        !family ||
        !description ||
        !hasFamilyAccess(family, req.user._id.toString())
      ) {
        return res
          .status(403)
          .json({ message: "Unauthorized access to family" });
      }

      const processFiles = async (files, folder) => {
        if (!files || files.length === 0) return [];
        return Promise.all(
          files.map((file) =>
            uploadToBackblaze(file.buffer, file.originalname, folder),
          ),
        );
      };

      const [imageUrls, audioUrls, videoUrls] = await Promise.all([
        processFiles(req.files?.["images"], "safety-nets/images"),
        processFiles(req.files?.["audios"], "safety-nets/audios"),
        processFiles(req.files?.["videos"], "safety-nets/videos"),
      ]);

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
        assignedUsers: parsedAssigned,
        triggerDate,
        isEditable: parseBoolean(isEditable, true),
        shareToMe: shareToMeBool,
      });

      let privateNote = null;
      if (shareToMeBool) {
        // Strictly private to req.user._id: do NOT emit family feed cards or share with family members
        privateNote = await syncPrivateNoteFromSafetyNet(
          req.user._id,
          safetyNet,
          familyId,
        );
      } else {
        postFamilyActivity(req.app.get("io"), {
          familyId,
          authorId: req.user._id,
          sourceType: "safety_net",
          sourceId: safetyNet._id,
          title: "Safety Net vault sealed",
          body: `"${safetyNet.title}" opens on ${new Date(
            safetyNet.triggerDate,
          ).toDateString()}`,
          toSelf: true,
          extra: { triggerDate: safetyNet.triggerDate },
        });
      }

      res.status(201).json({
        message: shareToMeBool
          ? "Safety Net saved privately to your Notes"
          : "Safety Net created",
        safetyNet,
        privateNote,
      });
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  },
);

// ---------------------------------------------------------
// 2. EDIT / UPDATE SAFETY NET (Full owner edit allowed)
// ---------------------------------------------------------
router.put(
  "/:id",
  protect,
  upload.fields([
    { name: "images", maxCount: 5 },
    { name: "audios", maxCount: 5 },
    { name: "videos", maxCount: 2 },
  ]),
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

      const processFiles = async (files, folder) => {
        if (!files || files.length === 0) return [];
        return Promise.all(
          files.map((file) =>
            uploadToBackblaze(file.buffer, file.originalname, folder),
          ),
        );
      };

      const [newImages, newAudios, newVideos] = await Promise.all([
        processFiles(req.files?.["images"], "safety-nets/images"),
        processFiles(req.files?.["audios"], "safety-nets/audios"),
        processFiles(req.files?.["videos"], "safety-nets/videos"),
      ]);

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
      if (updatedNet.shareToMe) {
        privateNote = await syncPrivateNoteFromSafetyNet(
          req.user._id,
          updatedNet,
          updatedNet.family,
        );
      }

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

    if (restored.shareToMe) {
      await PrivateNote.findOneAndUpdate(
        { ownerId: req.user._id, sourceSafetyNetId: restored._id },
        { $set: { deletedAt: null, purgeAfter: null } },
      );
    }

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

      if (net.shareToMe) {
        await PrivateNote.deleteOne({
          ownerId: userId,
          sourceSafetyNetId: net._id,
        });
      }

      await SafetyNet.findByIdAndDelete(req.params.id);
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

      if (net.shareToMe) {
        await PrivateNote.findOneAndUpdate(
          { ownerId: userId, sourceSafetyNetId: net._id },
          { $set: { deletedAt: now, purgeAfter } },
        );
      }

      return res.status(200).json({
        message: "Moved to Trash for 90 days",
        safetyNet: trashed,
        purgeAfter,
      });
    }

    await SafetyNet.findByIdAndUpdate(req.params.id, {
      $addToSet: { hiddenFor: userId },
    });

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
