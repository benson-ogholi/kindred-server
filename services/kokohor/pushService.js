const { Expo } = require("expo-server-sdk");
const User = require("../../models/kokohor/User");
const voipPush = require("./voipPush");
const { sendWebPush } = require("./webPush");

const expo = new Expo();

/**
 * Consolidated Expo push sender for the kokohor module.
 *
 * Audit finding (objective #7): index.js's `sendCallPush` (used for
 * kookohor-* 1-1 call ringing) read `user.fcmToken` and sent through
 * firebase-admin's `admin.messaging()`. Neither works:
 *   - The User schema (models/kokohor/User.js) has no `fcmToken` field at
 *     all — only `expoPushToken` and `voipPushToken` — so that lookup was
 *     always undefined and the function returned early every time.
 *   - firebase-admin was only ever initialized for this one call site;
 *     nothing else in the module uses it.
 * Meanwhile `utils/notificationHelper.js` and `utils/notifyUser.js` both
 * already have working (and nearly identical) Expo-based senders using the
 * real `expoPushToken` field. This service is the single place that
 * replaces all three: index.js's integration snippet swaps its local
 * `sendCallPush` for `sendCallRingingPush` below instead of patching the
 * firebase-admin call in place.
 */

async function _deliver(message) {
  if (!Expo.isExpoPushToken(message.to)) return { status: "error", message: "invalid token" };
  const chunks = expo.chunkPushNotifications([message]);
  const tickets = [];
  for (const chunk of chunks) {
    try {
      tickets.push(...(await expo.sendPushNotificationsAsync(chunk)));
    } catch (err) {
      console.error("[pushService] chunk send failed:", err.message);
    }
  }
  for (const ticket of tickets) {
    if (ticket.status === "error") {
      // e.g. InvalidCredentials = FCM / APNs keys not uploaded to Expo
      // (eas credentials) — every push to that platform silently fails.
      console.error(
        `[pushService] push rejected (${ticket.details?.error || "unknown"}): ${ticket.message || ""}`
      );
    }
    if (ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered") {
      // Token is dead — best-effort cleanup so we stop retrying it.
      await User.updateOne({ expoPushToken: message.to }, { $unset: { expoPushToken: "" } }).catch(() => {});
    }
  }
  return tickets[0] || { status: "error", message: "no ticket" };
}

/**
 * Generic single-user push, respecting notificationPreferences.push.enabled.
 */
async function sendToUser(userId, { title, body, data = {}, priority = "high", channelId = "kokohor_general" }) {
  const user = await User.findById(userId).select("expoPushToken notificationPreferences").lean();
  if (!user) return;
  if (user.notificationPreferences?.push?.enabled === false) return;
  sendWebPush(userId, { title, body, data });
  if (!user.expoPushToken || !Expo.isExpoPushToken(user.expoPushToken)) return;

  return _deliver({
    to: user.expoPushToken,
    sound: "default",
    title,
    body,
    data,
    priority,
    channelId,
    ttl: 60 * 60,
  });
}

/**
 * High-priority, data-only ringing push for an incoming kokohor call
 * (1-1 or group). Replaces the broken firebase-admin `sendCallPush`.
 * Bypasses the user's general push toggle (ringing is latency-sensitive
 * and consent for calls is implicit in using the calling feature), but
 * still requires a real token and skips cleanly if there is none.
 */
async function sendCallRingingPush(userId, data = {}, ttlSeconds = 40) {
  const user = await User.findById(userId)
    .select("expoPushToken pushPlatform voipPushToken")
    .lean();
  if (!user) return;

  // Browsers must show something for every push, so a cancelled call replaces
  // the ringing notification instead of removing it (public/sw.js in the app).
  const isVideoCall = data.callType === "video";
  sendWebPush(userId, {
    title: data.type === "call_cancelled" ? "Call ended" : isVideoCall ? "Incoming video call" : "Incoming call",
    body:
      data.type === "call_cancelled"
        ? data.callerName || ""
        : `${data.callerName || "Someone"} is calling you on Kokohor`,
    data,
    ttl: ttlSeconds,
  });

  // iOS, real ringing: a VoIP push is the only thing iOS delivers to a
  // closed or locked app, and the app turns it into the CallKit call screen
  // (accept / decline, lock screen, ringtone). Used whenever the device has
  // registered a VoIP token and the APNs key is configured; otherwise this
  // falls through to the visible alert below.
  if (
    data.type === "incoming_call" &&
    user.voipPushToken &&
    voipPush.isConfigured()
  ) {
    const result = await voipPush.sendIncomingCallVoip(
      user.voipPushToken,
      data,
      ttlSeconds
    );
    if (result.ok) return { status: "ok", via: "voip" };
    if (result.invalidToken) {
      await User.updateOne(
        { _id: userId, voipPushToken: user.voipPushToken },
        { $unset: { voipPushToken: "" } }
      ).catch(() => {});
    }
  }

  if (!user.expoPushToken || !Expo.isExpoPushToken(user.expoPushToken)) return;

  const strData = {};
  Object.entries(data).forEach(([k, v]) => (strData[k] = String(v ?? "")));

  if (user.pushPlatform === "ios") {
    // iOS never wakes a closed app for a data-only push, so the call would
    // never show. Send a visible, time-sensitive alert instead; tapping it
    // opens the app, which picks the call up (app/_layout.tsx).
    // (Full-screen CallKit ringing on iOS needs VoIP pushes via APNs.)
    if (data.type === "call_cancelled") return; // can't retract an alert; it expires
    const isVideo = data.callType === "video";
    return _deliver({
      to: user.expoPushToken,
      title: isVideo ? "📹 Incoming video call" : "📞 Incoming call",
      body: `${data.callerName || "Someone"} is calling you on Kokohor`,
      sound: "default",
      data: strData,
      priority: "high",
      interruptionLevel: "time-sensitive",
      ttl: ttlSeconds,
    });
  }

  return _deliver({
    to: user.expoPushToken,
    // Android: data-only and high priority, so the app's background task
    // (src/services/Callbackground.ts, registered in index.js) wakes even
    // when the app is closed and shows the full-screen ringing notification.
    data: strData,
    priority: "high",
    channelId: "kokohor_calls",
    ttl: ttlSeconds,
  });
}

/** Fan-out helper for group-call ringing / feed events to many recipients at once. */
async function sendToUsers(userIds, payload) {
  await Promise.all(userIds.map((id) => sendToUser(id, payload).catch((e) => console.error("[pushService] sendToUsers:", e.message))));
}

/**
 * Group-call ringing. Unlike 1-1 calls (which have a native incoming-call
 * handler), group calls are opened from a normal visible notification —
 * a data-only push is never displayed on Android when the app is closed,
 * so this one carries a title/body on the "incoming_calls" channel the app
 * creates (src/services/pushSetup.ts). Tapping it opens the group call.
 */
async function sendGroupCallRingingPush(userIds, callPayload) {
  const User = require("../../models/kokohor/User");
  const Family = require("../../models/kokohor/Family");
  let callerName = "Someone";
  let familyName = "your family";
  try {
    const [caller, family] = await Promise.all([
      User.findById(callPayload.callerId).select("firstName lastName").lean(),
      Family.findById((callPayload.familyIds || [])[0]).select("familyName").lean(),
    ]);
    callerName = `${caller?.firstName || ""} ${caller?.lastName || ""}`.trim() || callerName;
    familyName = family?.familyName || familyName;
  } catch {}

  const data = {};
  Object.entries(callPayload).forEach(([k, v]) => {
    data[k] = Array.isArray(v) ? JSON.stringify(v) : String(v ?? "");
  });

  await Promise.all(
    userIds.map(async (id) => {
      try {
        const title = `📞 ${callerName} is calling`;
        const body = `Group call in ${familyName} — tap to join`;
        sendWebPush(id, { title, body, data, ttl: 45 });
        const user = await User.findById(id).select("expoPushToken").lean();
        if (!user?.expoPushToken || !Expo.isExpoPushToken(user.expoPushToken)) return;
        await _deliver({
          to: user.expoPushToken,
          title,
          body,
          sound: "default",
          data,
          priority: "high",
          channelId: "incoming_calls",
          ttl: 45,
        });
      } catch (e) {
        console.error("[pushService] groupCallRinging:", e.message);
      }
    })
  );
}

module.exports = {
  sendToUser,
  sendToUsers,
  sendCallRingingPush,
  sendGroupCallRingingPush,
};
