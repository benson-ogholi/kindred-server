// cron/kokohor/safetyNetCrons.js
//
// Releases Safety Net vaults whose trigger date has passed: marks them
// RELEASED, notifies each assigned user (in-app + push) and drops a card
// into the Family Chat that only the assigned users (and the creator) see.
//
// Started from index.js via `startSafetyNetCron(io)` once the database is
// connected.
const cron = require("node-cron");
const SafetyNet = require("../../models/kokohor/SafetyNet");
const Notification = require("../../models/kokohor/Notification");
const { sendPushNotificationToUser } = require("../../utils/notifyUser");
const { lockNotesForRelease, emitVault } = require("../../utils/kokohor/noteVaultSync");

let task = null;
let running = false;

async function releaseDueVaults(io) {
  if (running) return; // never overlap runs
  running = true;
  try {
    const now = new Date();
    const triggeredNets = await SafetyNet.find({
      triggerDate: { $lte: now },
      status: "PENDING",
      // A vault sitting in Trash must not be delivered.
      deletedAt: null,
    }).populate("assignedUsers createdBy", "firstName lastName");

    for (const net of triggeredNets) {
      // Mark first so a slow notification fan-out can't cause a double release.
      // Atomic claim: with more than one server instance only one of them
      // may release (and notify for) a given vault.
      const claimed = await SafetyNet.updateOne(
        { _id: net._id, status: "PENDING" },
        { $set: { status: "RELEASED", releasedAt: now } },
      );
      if (!claimed.modifiedCount) continue;
      net.status = "RELEASED";
      net.releasedAt = now;

      // Lock the vault into Personal Notes: the author's note becomes
      // read-only and each assigned member receives their own locked copy.
      let lockedNotes = [];
      try {
        lockedNotes = await lockNotesForRelease(io, net);
      } catch (e) {
        console.error("[safetyNetCron] note lock failed:", e.message);
      }
      const noteIdByOwner = new Map(lockedNotes.map((n) => [String(n.ownerId), String(n._id)]));
      emitVault(io, [net.createdBy, ...(net.assignedUsers || [])], {
        action: "released",
        safetyNetId: String(net._id),
        familyId: String(net.family),
      });

      const creatorName = net.createdBy?.firstName || "A family member";
      const creatorId = String(net.createdBy?._id || net.createdBy);
      const hidden = new Set((net.hiddenFor || []).map(String));
      const assigned = (net.assignedUsers || [])
        .filter(Boolean)
        .filter((u) => String(u._id) !== creatorId && !hidden.has(String(u._id)));

      // PERSONAL notifications only. A vault is between its author and the
      // people it was assigned to: each of them gets their own in-app
      // notification and push. Nothing goes to the family chat or to any
      // other member of the family.
      const notify = async (userId, title, message) => {
        try {
          await Notification.create({
            recipient: userId,
            familyId: net.family,
            type: "SAFETY_NET_RELEASED",
            title,
            message,
            relatedId: net._id,
          });
          await sendPushNotificationToUser(userId, {
            title,
            body: message,
            data: {
              type: "SAFETY_NET_RELEASED",
              familyId: String(net.family),
              relatedId: String(net._id),
              safetyNetId: String(net._id),
              noteId: noteIdByOwner.get(String(userId)) || "",
            },
          });
        } catch (e) {
          console.error("[safetyNetCron] notify failed:", e.message);
        }
      };

      await Promise.all(
        assigned.map((user) =>
          notify(
            user._id,
            "🔒 A Safety Net Vault has opened",
            `${creatorName} shared a vault with you: "${net.title}"`
          )
        )
      );

      // The author is told too — privately — that their vault went out.
      if (creatorId) {
        await notify(
          creatorId,
          "🔓 Your Safety Net Vault has opened",
          net.shareToMe
            ? `"${net.title}" is now open in your Personal Notes.`
            : assigned.length
              ? `"${net.title}" was delivered to ${assigned.length} ${assigned.length === 1 ? "person" : "people"}.`
              : `"${net.title}" has opened.`
        );
      }
    }
  } catch (err) {
    console.error("[safetyNetCron] run failed:", err.message);
  } finally {
    running = false;
  }
}

function startSafetyNetCron(io) {
  if (task) return task;
  task = cron.schedule("* * * * *", () => releaseDueVaults(io));
  return task;
}

module.exports = { startSafetyNetCron, releaseDueVaults };
