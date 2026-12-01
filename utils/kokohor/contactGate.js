const Message = require("../../models/kokohor/Message");
const ContactRequest = require("../../models/kokohor/ContactRequest");

/** Same convention the app uses (profile.tsx / directCall.ts): sorted ids, "_"-joined. */
function canonicalRoomUuid(a, b) {
  return [String(a), String(b)].sort().join("_");
}

/**
 * Legacy back-compat: a room that already has messages (from before this
 * feature shipped, or whose request doc is somehow missing) is treated as
 * already-approved rather than suddenly gating an existing conversation.
 */
async function isLegacyApprovedRoom(roomUuid) {
  return !!(await Message.exists({ roomUuid }));
}

/**
 * Creates a ContactRequest, tolerating the race where both sides reach
 * out at the same instant and two inserts race on the unique roomUuid
 * index — the loser just re-fetches what the winner created.
 */
async function createOrFetch(payload) {
  try {
    return await ContactRequest.create(payload);
  } catch (err) {
    if (err && err.code === 11000) {
      const existing = await ContactRequest.findOne({ roomUuid: payload.roomUuid });
      if (existing) return existing;
    }
    throw err;
  }
}

/**
 * Looks up — and self-heals — the connection status between two users for
 * a given roomUuid. Returns the ContactRequest doc (never null): creates
 * an implicit "approved" one for legacy rooms that predate this feature.
 */
async function getOrCreateStatus(roomUuid, userA, userB) {
  let doc = await ContactRequest.findOne({ roomUuid });
  if (doc) return doc;

  const legacy = await isLegacyApprovedRoom(roomUuid);
  doc = await createOrFetch({
    roomUuid,
    userIds: [String(userA), String(userB)].sort(),
    initiatorId: String(userA),
    status: legacy ? "approved" : "pending",
    kind: "message",
  });
  return doc;
}

/**
 * Call before persisting a 1-1 message. Decides whether this message is a
 * fresh "message request" (first contact), keeps an existing pending
 * request pending, auto-approves on reply, or passes straight through on
 * an already-approved/legacy room.
 *
 * Returns { status: "approved" | "pending", isFirstContact: boolean }
 */
async function gateMessage({ roomUuid, senderId, receiverId, preview }) {
  if (!roomUuid || !senderId || !receiverId) {
    return { status: "approved", isFirstContact: false };
  }
  let doc = await ContactRequest.findOne({ roomUuid });

  if (!doc) {
    const legacy = await isLegacyApprovedRoom(roomUuid);
    doc = await createOrFetch({
      roomUuid,
      userIds: [senderId, receiverId].map(String).sort(),
      initiatorId: String(senderId),
      status: legacy ? "approved" : "pending",
      kind: "message",
      lastPreview: preview || "",
    });
    return { status: doc.status, isFirstContact: doc.status === "pending" };
  }

  if (doc.status === "approved") {
    return { status: "approved", isFirstContact: false };
  }

  if (doc.status === "declined") {
    // Only the original would-be receiver declined; let them retry by
    // reopening as a fresh pending request from whoever is sending now.
    doc.status = "pending";
    doc.initiatorId = String(senderId);
    doc.lastPreview = preview || "";
    doc.respondedAt = undefined;
    await doc.save();
    return { status: "pending", isFirstContact: true };
  }

  // status === "pending"
  if (String(doc.initiatorId) !== String(senderId)) {
    // The original receiver is replying — that's an approval.
    doc.status = "approved";
    doc.respondedAt = new Date();
    await doc.save();
    return { status: "approved", isFirstContact: false };
  }

  // Initiator sending again before any response — still pending.
  doc.lastPreview = preview || doc.lastPreview;
  await doc.save();
  return { status: "pending", isFirstContact: false };
}

/**
 * Call before ringing someone for the first time. If there's no approved
 * connection yet, this records a call request instead of letting the
 * caller proceed to the live call screen.
 *
 * Returns { status: "approved" | "pending" }
 */
async function gateCall({ roomUuid, callerId, receiverId, callType }) {
  if (!roomUuid || !callerId || !receiverId) return { status: "approved" };
  const doc = await getOrCreateStatus(roomUuid, callerId, receiverId);

  if (doc.status === "approved") return { status: "approved" };

  if (doc.status === "declined") {
    doc.status = "pending";
    doc.initiatorId = String(callerId);
    doc.kind = "call";
    doc.lastCallType = callType || "audio";
    doc.respondedAt = undefined;
    await doc.save();
    return { status: "pending" };
  }

  // pending
  if (String(doc.initiatorId) !== String(callerId)) {
    // The other side is now the one trying to call — that counts as approval.
    doc.status = "approved";
    doc.respondedAt = new Date();
    await doc.save();
    return { status: "approved" };
  }

  doc.kind = "call";
  doc.lastCallType = callType || "audio";
  await doc.save();
  return { status: "pending" };
}

module.exports = {
  canonicalRoomUuid,
  getOrCreateStatus,
  gateMessage,
  gateCall,
};
