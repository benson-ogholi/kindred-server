const webpush = require("web-push");
const { WebPushSubscription, WebPushKeys } = require("../../models/kokohor/WebPush");

/** Notifications for people using Kokohor in a browser or from their home screen. */

const MAX_BROWSERS_PER_USER = 10;
const SUBJECT = "https://www.kokohorcircle.com";

// The server posts to the address a browser hands us, so only the browser
// makers' own push services are accepted.
const PUSH_HOSTS = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;

function isPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && !url.port && PUSH_HOSTS.test(url.hostname);
  } catch {
    return false;
  }
}

let keysPromise = null;
function getKeys() {
  if (!keysPromise) {
    keysPromise = (async () => {
      const fresh = webpush.generateVAPIDKeys();
      // $setOnInsert: if two servers start together, both end up with one pair.
      const save = () =>
        WebPushKeys.findOneAndUpdate(
          { _id: "vapid" },
          { $setOnInsert: fresh },
          { upsert: true, returnDocument: "after" }
        )
          .select("+privateKey")
          .lean();
      return save().catch((err) => {
        if (err.code === 11000) return save();
        throw err;
      });
    })().catch((err) => {
      keysPromise = null; // try again next time
      throw err;
    });
  }
  return keysPromise;
}

const getPublicKey = async () => (await getKeys()).publicKey;

async function subscribe(userId, subscription) {
  const { endpoint, keys } = subscription || {};
  if (
    typeof endpoint !== "string" ||
    endpoint.length > 2000 ||
    typeof keys?.p256dh !== "string" ||
    typeof keys?.auth !== "string" ||
    !isPushEndpoint(endpoint)
  ) {
    return false;
  }
  // Keyed by browser: signing in as someone else there moves it to them.
  await WebPushSubscription.findOneAndUpdate(
    { endpoint },
    { $set: { user: userId, keys: { p256dh: keys.p256dh, auth: keys.auth } } },
    { upsert: true }
  );
  const extra = await WebPushSubscription.find({ user: userId })
    .sort({ updatedAt: -1 })
    .skip(MAX_BROWSERS_PER_USER)
    .select("_id")
    .lean();
  if (extra.length) await WebPushSubscription.deleteMany({ _id: { $in: extra.map((s) => s._id) } });
  return true;
}

const unsubscribe = (userId, endpoint) =>
  WebPushSubscription.deleteOne({ user: userId, endpoint: String(endpoint || "") });

/**
 * Sends to every browser the user turned notifications on in. Callers apply
 * the user's preferences first. Never throws: push is best-effort.
 */
async function sendWebPush(userId, { title, body, data = {}, ttl = 3600 }) {
  try {
    const subs = await WebPushSubscription.find({ user: userId }).lean();
    if (!subs.length) return;
    const { publicKey, privateKey } = await getKeys();
    const text = (value, max) => String(value ?? "").slice(0, max);
    let payload = JSON.stringify({ title: text(title, 120), body: text(body, 400), data });
    // Push services refuse messages over 4 KB; the text still arrives.
    if (Buffer.byteLength(payload) > 3500) {
      payload = JSON.stringify({ title: text(title, 120), body: text(body, 400), data: { type: data.type, router: data.router } });
    }
    await Promise.all(
      subs.map((sub) =>
        webpush
          .sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, {
            TTL: ttl,
            urgency: "high",
            timeout: 10000,
            vapidDetails: { subject: SUBJECT, publicKey, privateKey },
          })
          .catch(async (err) => {
            if (err.statusCode === 404 || err.statusCode === 410) {
              await WebPushSubscription.deleteOne({ _id: sub._id }); // permission withdrawn
            } else {
              console.error(`[webPush] send failed (${err.statusCode || err.message})`);
            }
          })
      )
    );
  } catch (err) {
    console.error("[webPush]", err.message);
  }
}

module.exports = { getPublicKey, subscribe, unsubscribe, sendWebPush, isPushEndpoint };
