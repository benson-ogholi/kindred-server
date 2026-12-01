const express = require("express");
const router = express.Router();
const User = require("../../models/kokohor/User");
const ContactRequest = require("../../models/kokohor/ContactRequest");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const { sendPushNotificationToUser } = require("../../utils/notifyUser");
const { canonicalRoomUuid, getOrCreateStatus, gateCall } = require("../../utils/kokohor/contactGate");

const NAME_SELECT = "firstName lastName fullName profilePicture";
const displayName = (u) =>
  (u?.fullName || `${u?.firstName || ""} ${u?.lastName || ""}`).trim() || "Member";

function viewerStatus(doc, meId) {
  if (!doc) return "none";
  if (doc.status === "approved") return "approved";
  if (doc.status === "declined") return "declined";
  // pending
  return String(doc.initiatorId) === String(meId) ? "pending_sent" : "pending_received";
}

/** GET /api/v1/connections/status/:otherUserId */
router.get("/status/:otherUserId", protect, async (req, res) => {
  try {
    const meId = req.user._id.toString();
    const otherId = req.params.otherUserId;
    if (!otherId || otherId === meId) {
      return res.json({ success: true, status: "approved", roomUuid: null });
    }
    const roomUuid = canonicalRoomUuid(meId, otherId);
    const doc = await getOrCreateStatus(roomUuid, meId, otherId);
    res.json({ success: true, status: viewerStatus(doc, meId), roomUuid });
  } catch (err) {
    console.error("[connections/status] error:", err);
    res.status(500).json({ success: false, error: "Failed to check status" });
  }
});

/** GET /api/v1/connections/requests — pending requests I've RECEIVED */
router.get("/requests", protect, async (req, res) => {
  try {
    const meId = req.user._id.toString();
    const docs = await ContactRequest.find({
      status: "pending",
      userIds: meId,
      initiatorId: { $ne: meId },
    })
      .sort({ updatedAt: -1 })
      .lean();

    const otherIds = docs.map((d) => d.initiatorId);
    const users = await User.find({ _id: { $in: otherIds } }).select(NAME_SELECT).lean();
    const byId = Object.fromEntries(users.map((u) => [u._id.toString(), u]));

    res.json({
      success: true,
      requests: docs.map((d) => ({
        roomUuid: d.roomUuid,
        kind: d.kind,
        preview: d.lastPreview,
        callType: d.lastCallType,
        fromUserId: d.initiatorId,
        fromUserName: displayName(byId[d.initiatorId]),
        fromUserProfilePicture: byId[d.initiatorId]?.profilePicture || "",
        createdAt: d.createdAt,
      })),
    });
  } catch (err) {
    console.error("[connections/requests] error:", err);
    res.status(500).json({ success: false, error: "Failed to load requests" });
  }
});

/** POST /api/v1/connections/:roomUuid/respond  { action: "approve" | "decline" } */
router.post("/:roomUuid/respond", protect, async (req, res) => {
  try {
    const meId = req.user._id.toString();
    const { roomUuid } = req.params;
    const { action } = req.body || {};
    if (!["approve", "decline"].includes(action)) {
      return res.status(400).json({ success: false, error: "Invalid action" });
    }

    const doc = await ContactRequest.findOne({ roomUuid });
    if (!doc || !doc.userIds.map(String).includes(meId)) {
      return res.status(404).json({ success: false, error: "Request not found" });
    }
    if (String(doc.initiatorId) === meId) {
      return res.status(403).json({ success: false, error: "Only the recipient can respond" });
    }

    doc.status = action === "approve" ? "approved" : "declined";
    doc.respondedAt = new Date();
    await doc.save();

    if (action === "approve") {
      sendPushNotificationToUser(doc.initiatorId, {
        title: "Request approved",
        body: `${req.user.firstName || "They"} accepted your ${doc.kind === "call" ? "call" : "message"} request.`,
        router: doc.kind === "call" ? "/call/audio-call" : "/messages/chat",
        data: { type: "contact_request_approved", roomUuid, kind: doc.kind, otherUserId: meId },
      }).catch((e) => console.error("[connections/respond] push failed:", e));
    }

    res.json({ success: true, status: doc.status });
  } catch (err) {
    console.error("[connections/respond] error:", err);
    res.status(500).json({ success: false, error: "Failed to respond" });
  }
});

/** POST /api/v1/connections/:otherUserId/call-request  { callType } */
router.post("/:otherUserId/call-request", protect, async (req, res) => {
  try {
    const meId = req.user._id.toString();
    const otherId = req.params.otherUserId;
    const callType = req.body?.callType === "video" ? "video" : "audio";
    if (!otherId || otherId === meId) {
      return res.status(400).json({ success: false, error: "Invalid target" });
    }

    const roomUuid = canonicalRoomUuid(meId, otherId);
    const gate = await gateCall({ roomUuid, callerId: meId, receiverId: otherId, callType });

    if (gate.status === "approved") {
      // Already connected — caller should just place the call directly.
      return res.json({ success: true, status: "approved", roomUuid });
    }

    const me = await User.findById(meId).select(NAME_SELECT).lean();
    sendPushNotificationToUser(otherId, {
      title: displayName(me),
      body: `wants to ${callType === "video" ? "video call" : "call"} you`,
      router: "/messages/requests",
      data: {
        type: "call_request",
        roomUuid,
        callType,
        fromUserId: meId,
        fromUserName: displayName(me),
      },
      sound: "default",
    }).catch((e) => console.error("[connections/call-request] push failed:", e));

    res.json({ success: true, status: "pending", roomUuid });
  } catch (err) {
    console.error("[connections/call-request] error:", err);
    res.status(500).json({ success: false, error: "Failed to send call request" });
  }
});

module.exports = router;
