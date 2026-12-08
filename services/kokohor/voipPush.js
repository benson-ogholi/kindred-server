const http2 = require("http2");
const crypto = require("crypto");
const fs = require("fs");
const jwt = require("jsonwebtoken");

/**
 * APNs VoIP (PushKit) sender for incoming calls on iOS.
 *
 * Why this exists: iOS never wakes a closed or suspended app for a normal
 * push, so an ordinary notification can only ever show a banner — the phone
 * does not ring, there is no accept/decline, and nothing appears on the lock
 * screen as a call. A VoIP push is the one thing iOS delivers to a killed
 * app; the app (expo-callkit-telecom) parses it natively and shows the real
 * CallKit incoming-call screen before any JavaScript runs.
 *
 * Expo's push service cannot send VoIP pushes, so this talks to APNs
 * directly over HTTP/2 with a provider token (.p8 key). Configuration:
 *
 *   APNS_KEY_ID        Key ID of the APNs Auth Key (.p8) from Apple Developer
 *   APNS_AUTH_KEY      the .p8 contents (newlines may be written as \n), or
 *   APNS_AUTH_KEY_PATH path to the .p8 file
 *   APPLE_TEAM_ID      Apple team id (already used for universal links)
 *   IOS_BUNDLE_ID      app bundle id (already used for universal links)
 *   APNS_PRODUCTION    "false" to use the sandbox host first (dev builds)
 *
 * With any of these missing `isConfigured()` is false and callers fall back
 * to the visible alert push — the previous behaviour — so a server without
 * the key keeps working exactly as before.
 */

const PROD_HOST = "https://api.push.apple.com";
const SANDBOX_HOST = "https://api.sandbox.push.apple.com";

let cachedKey = null;
function authKey() {
  if (cachedKey !== null) return cachedKey;
  let key = process.env.APNS_AUTH_KEY || "";
  if (!key && process.env.APNS_AUTH_KEY_PATH) {
    try {
      key = fs.readFileSync(process.env.APNS_AUTH_KEY_PATH, "utf8");
    } catch (err) {
      console.error("[voipPush] cannot read APNS_AUTH_KEY_PATH:", err.message);
    }
  }
  cachedKey = key.replace(/\\n/g, "\n").trim();
  return cachedKey;
}

function isConfigured() {
  return !!(
    process.env.APNS_KEY_ID &&
    process.env.APPLE_TEAM_ID &&
    process.env.IOS_BUNDLE_ID &&
    authKey()
  );
}

// APNs rejects provider tokens older than an hour and throttles ones that
// are regenerated too often, so one token is reused for 45 minutes.
let cachedJwt = { token: null, at: 0 };
function providerToken() {
  if (cachedJwt.token && Date.now() - cachedJwt.at < 45 * 60 * 1000) {
    return cachedJwt.token;
  }
  const token = jwt.sign({}, authKey(), {
    algorithm: "ES256",
    issuer: process.env.APPLE_TEAM_ID,
    header: { alg: "ES256", kid: process.env.APNS_KEY_ID },
  });
  cachedJwt = { token, at: Date.now() };
  return token;
}

function post(host, deviceToken, payload, ttlSeconds) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch {}
      resolve(result);
    };

    let client;
    try {
      client = http2.connect(host);
    } catch (err) {
      return resolve({ ok: false, status: 0, reason: err.message });
    }
    client.on("error", (err) => finish({ ok: false, status: 0, reason: err.message }));

    const body = JSON.stringify(payload);
    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${deviceToken}`,
      authorization: `bearer ${providerToken()}`,
      "apns-topic": `${process.env.IOS_BUNDLE_ID}.voip`,
      "apns-push-type": "voip",
      "apns-priority": "10",
      "apns-expiration": String(Math.floor(Date.now() / 1000) + ttlSeconds),
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });

    let status = 0;
    let data = "";
    req.setEncoding("utf8");
    req.on("response", (headers) => {
      status = Number(headers[":status"]) || 0;
    });
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      let reason = "";
      try {
        reason = JSON.parse(data || "{}").reason || "";
      } catch {}
      finish({ ok: status === 200, status, reason });
    });
    req.on("error", (err) => finish({ ok: false, status: 0, reason: err.message }));
    req.setTimeout(8000, () => {
      try {
        req.close();
      } catch {}
      finish({ ok: false, status: 0, reason: "timeout" });
    });
    req.end(body);
  });
}

/**
 * Sends one incoming-call VoIP push.
 *
 * @param {string} deviceToken  the PushKit token the app registered
 * @param {object} call         { roomId, eventId, callerId, receiverId,
 *                                callerName, callerProfilePicture, callType,
 *                                sentAt, ... } — the same payload the socket
 *                                `incoming-call` event carries
 * @returns {{ok:boolean, status:number, reason:string, invalidToken:boolean}}
 */
async function sendIncomingCallVoip(deviceToken, call, ttlSeconds = 40) {
  if (!isConfigured() || !deviceToken) {
    return { ok: false, status: 0, reason: "not_configured", invalidToken: false };
  }

  const metadata = {};
  Object.entries(call || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) metadata[k] = String(v);
  });

  const payload = {
    // PushKit ignores `aps`; the app reads `incomingCall` natively.
    aps: {},
    incomingCall: {
      eventId: call.eventId || crypto.randomUUID(),
      serverCallId: String(call.roomId),
      hasVideo: call.callType === "video",
      startedAt: new Date(Number(call.sentAt) || Date.now()).toISOString(),
      caller: {
        id: String(call.callerId || "unknown"),
        displayName: call.callerName || "Kokohor",
        ...(call.callerProfilePicture
          ? { avatarUrl: String(call.callerProfilePicture) }
          : {}),
      },
      metadata,
    },
  };

  const sandboxFirst = process.env.APNS_PRODUCTION === "false";
  const hosts = sandboxFirst ? [SANDBOX_HOST, PROD_HOST] : [PROD_HOST, SANDBOX_HOST];

  let result = await post(hosts[0], deviceToken, payload, ttlSeconds);
  // A token minted by a development build is unknown to the production
  // host (and the reverse). Try the other environment once before giving up.
  if (!result.ok && result.reason === "BadDeviceToken") {
    result = await post(hosts[1], deviceToken, payload, ttlSeconds);
  }

  if (!result.ok) {
    console.error(
      `[voipPush] APNs rejected the VoIP push (${result.status} ${result.reason || "no reason"})`
    );
  }
  const invalidToken =
    result.status === 410 ||
    result.reason === "BadDeviceToken" ||
    result.reason === "Unregistered" ||
    result.reason === "DeviceTokenNotForTopic";
  return { ...result, invalidToken };
}

module.exports = { isConfigured, sendIncomingCallVoip };
