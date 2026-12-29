const mongoose = require("mongoose");

/** One browser that agreed to receive notifications, for the account signed in there. */
const WebPushSubscription = mongoose.model(
  "WebPushSubscription",
  new mongoose.Schema(
    {
      user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
      endpoint: { type: String, required: true, unique: true },
      keys: { p256dh: { type: String, required: true }, auth: { type: String, required: true } },
    },
    { timestamps: true }
  )
);

/**
 * The server's own sending keys, made once on first use. Browsers tie their
 * subscription to the public key, so it must stay the same across restarts.
 */
const WebPushKeys = mongoose.model(
  "WebPushKeys",
  new mongoose.Schema({ _id: String, publicKey: String, privateKey: { type: String, select: false } })
);

module.exports = { WebPushSubscription, WebPushKeys };
