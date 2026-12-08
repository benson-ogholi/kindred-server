const Message = require("../../models/kokohor/Message");
const User = require("../../models/kokohor/User");
const { uploadToBackblaze } = require("../../utils/uploadToBackblaze");
const { sendPushNotificationToUser } = require("../../utils/notifyUser");
const { userRoom } = require("../../config/kokohor/socketRooms");
const { isBlockedBetween } = require("../../utils/kokohor/moderation");
const { authUserId } = require("../../middlewares/kokohor/socketAuth");
const { gateMessage } = require("../../utils/kokohor/contactGate");
const { checkChildCommunication } = require("../../utils/kokohor/parental");

/**
 * A user may only read/write a DM room they belong to: the room id is built
 * from both user ids (members screen) or they already have messages in it.
 */
async function canAccessRoom(userId, roomUuid) {
  if (!userId || !roomUuid) return false;
  if (String(roomUuid).includes(String(userId))) return true;
  try {
    return !!(await Message.exists({
      roomUuid,
      $or: [{ senderId: String(userId) }, { receiverId: String(userId) }],
    }));
  } catch {
    return false;
  }
}

/**
 * Dedicated Kokohor 1-1 chat module, extracted verbatim (same event names,
 * same payload shapes, same DB/push side effects) from index.js's single
 * giant `io.on("connection", ...)` handler, where this used to live
 * interleaved with the PR-module chat handlers and the 1-1 call signaling.
 *
 * Deliberately NOT moved here (left in index.js): `get_calls`,
 * `get_conversations`, and `disconnect` — those three are entangled with
 * both messaging AND the 1-1 "kookohor-*" call presence/online-status logic
 * (`onlineUsers`, `User.isOnline`/`socketId`), so extracting them separately
 * from the call code they share state with was judged higher-risk than
 * reward for this pass. `onlineUsers` itself also stays owned by index.js
 * and is passed in by reference (same Map instance) so "who's online"
 * bookkeeping for calls and messaging never drifts apart.
 *
 * No event names, payloads, or behavior changed — this is a pure extraction.
 */
function registerMessageSocketHandlers(io, socket, { onlineUsers }) {
  socket.on("register_user", async ({ userId: claimedUserId } = {}) => {
    const userId = authUserId(socket, claimedUserId);
    if (!userId) return;
    const cleanUserId = userId.toString();
    onlineUsers.set(cleanUserId, socket.id);
    socket.userId = cleanUserId;
    socket.join(userRoom(cleanUserId));
    try {
      const user = await User.findById(cleanUserId);
      if (user) {
        user.socketId = socket.id;
        user.isOnline = true;
        await user.save();
        console.log(
          `🟢 [register_user] User ${cleanUserId} is now ONLINE (socket ${socket.id})`
        );
      }
    } catch (err) {
      console.error("[register_user] DB update failed:", err);
    }
  });

  socket.on("join_room", async (data) => {

    const { uuid } = data || {};
    const userId = authUserId(socket, data?.userId);
    if (!uuid) {
      console.log("⚠️ [join_room] FAILED: Missing uuid in payload");
      return;
    }
    if (!userId || !(await canAccessRoom(userId, uuid))) {
      return socket.emit("error", { message: "Not allowed to open this conversation" });
    }

    socket.join(uuid);
    console.log(`🏠 [join_room] Socket ${socket.id} joined room: ${uuid}`);

    try {
      console.log(
        `⏳ [join_room] Marking unread messages as read for receiverId: ${userId} in room: ${uuid}`
      );
      const updateResult = await Message.updateMany(
        { roomUuid: uuid, receiverId: userId, isRead: false },
        { $set: { isRead: true, readAt: new Date(), deliveredAt: new Date() } }
      );
      console.log(`📖 [join_room] marked ${updateResult.modifiedCount || 0} read`);

      console.log(`⏳ [join_room] Fetching message history...`);
      const history = await Message.find({ roomUuid: uuid })
        .sort({ timestamp: 1 })
        .lean();

      const mappedHistory = history
        // "Delete for me" — never show it back to the user who hid it.
        .filter((msg) => !(msg.hiddenFor || []).some((id) => String(id) === String(userId)))
        .map((msg) => {
          const isImage = msg.messageType === "image";
          const isVoice = msg.messageType === "voice";
          const isGif = msg.messageType === "gif";
          const deleted = !!msg.deletedForEveryone;

          return {
            uuid: msg.messageUuid || msg.uuid,
            message: deleted ? "" : msg.message,
            senderName: msg.senderName,
            senderId: msg.senderId,
            timestamp: msg.timestamp
              ? msg.timestamp.toISOString()
              : new Date().toISOString(),
            messageType: msg.messageType || "text",
            imageuri: !deleted && (isImage || isGif) ? msg.imageuri || msg.mediaUri || undefined : undefined,
            gifPreviewUrl: !deleted && isGif ? msg.gifPreviewUrl || "" : undefined,
            audioUri: !deleted && isVoice ? msg.audioUri || msg.mediaUri || undefined : undefined,
            videouri: deleted ? "" : msg.videouri || "",
            duration: msg.duration || 0,
            ...(msg.messageType === "call" && {
              callStatus: msg.callStatus || "ended",
              callType: msg.callType || "audio",
            }),
            status: msg.readAt ? "read" : msg.deliveredAt ? "delivered" : "sent",
            isRead: msg.isRead || false,
            deleted,
            edited: !deleted && !!msg.editedAt,
            reactions: deleted ? [] : msg.reactions || [],
            replyTo: deleted ? undefined : msg.replyTo || undefined,
          };
        });

      console.log(
        `📤 [join_room] EMITTING LOAD_MESSAGES (Count: ${mappedHistory.length}) to socket.`
      );
      socket.emit("load_messages", mappedHistory);

      const readUpdate = { roomUuid: uuid, readerId: userId };
      io.to(uuid).emit("messages_marked_read", readUpdate);
      console.log(
        `✅ [join_room] Broadcasted 'messages_marked_read' to room: ${uuid}`
      );
    } catch (err) {
      console.error("❌ [join_room] Error joining room:", err);
    }
  });

  socket.on("send_message", async (data) => {
    console.log(
      "📥 [send_message] Received message payload from:",
      data.userId,
      "to room:",
      data.uuid
    );

    const senderId = authUserId(socket, data?.userId);
    if (!senderId) {
      return socket.emit("message_error", { messageUuid: data?.messageUuid, error: "unauthorized" });
    }
    const {
      uuid: roomUuid,
      message: textMessage,
      fullName: senderName,
      receiverId,
      messageUuid,
      messageType = "text",
      mediaUri: base64Media,
      gifUrl,
      gifPreviewUrl = "",
      duration = 0,
      receiverProfilePicture = "",
      senderProfilePicture = "",
      replyTo,
    } = data;

    if (!roomUuid || !senderId || !receiverId || !messageUuid) {
      console.error(`❌ [send_message] Missing required fields in payload.`);
      return socket.emit("error", { message: "Missing required fields" });
    }

    if (!(await canAccessRoom(senderId, roomUuid))) {
      return socket.emit("message_error", { messageUuid, error: "unauthorized" });
    }
    if (String(receiverId) === String(senderId)) {
      return socket.emit("message_error", { messageUuid, error: "invalid receiver" });
    }

    // Block check: either side blocked the other → don't deliver.
    if (await isBlockedBetween(senderId, receiverId)) {
      return socket.emit("message_error", {
        messageUuid,
        error: "blocked",
        message: "You can't message this user.",
      });
    }

    // PARENTAL CONTROLS — checked in BOTH directions, because a child must
    // be protected from strangers messaging them just as much as from
    // messaging out. Quiet hours are enforced on the child's own sending.
    try {
      const [senderUser, receiverUser] = await Promise.all([
        User.findById(senderId),
        User.findById(receiverId),
      ]);

      if (senderUser) {
        const outbound = await checkChildCommunication(senderUser, receiverId, "message");
        if (!outbound.allowed) {
          return socket.emit("message_error", {
            messageUuid,
            error: outbound.reason,
            message: outbound.message,
          });
        }
      }
      if (receiverUser) {
        const inbound = await checkChildCommunication(receiverUser, senderId, "message");
        if (!inbound.allowed) {
          return socket.emit("message_error", {
            messageUuid,
            error: "recipient_restricted",
            message: "This person isn't accepting messages from outside their family circle.",
          });
        }
      }
    } catch (parentalErr) {
      console.error("❌ [send_message] parental check failed:", parentalErr);
    }

    // First-contact gate: a message to someone never messaged before (and
    // who hasn't messaged me) goes out as a Message Request rather than a
    // normal message. Replying auto-approves, same as everything else.
    let contactGate = { status: "approved", isFirstContact: false };
    try {
      contactGate = await gateMessage({
        roomUuid,
        senderId,
        receiverId,
        preview: textMessage || (messageType !== "text" ? `Sent a ${messageType}` : ""),
      });
    } catch (gateErr) {
      console.error("❌ [send_message] contact gate failed (passing through):", gateErr);
    }

    try {
      let imageuri = "",
        videouri = "",
        audioUri = "";

      if (messageType === "gif" && gifUrl) {
        // GIFs already live at a provider URL — no upload needed.
        imageuri = gifUrl;
      } else if (base64Media && messageType !== "text") {
        console.log(
          `⏳ [send_message] Processing base64 media upload for type: ${messageType}...`
        );
        const parts = base64Media.split(";base64,");
        const base64Data = parts.length > 1 ? parts.pop() : parts[0];
        const fileBuffer = Buffer.from(base64Data, "base64");

        const extensionMap = { image: "jpg", video: "mp4", voice: "m4a" };
        const extension = extensionMap[messageType] || "bin";
        const fileName = `${messageType}s/${messageUuid}.${extension}`;

        const uploadedUrl = await uploadToBackblaze(
          fileBuffer,
          fileName,
          "chat_attachments"
        );

        if (messageType === "image") imageuri = uploadedUrl;
        else if (messageType === "video") videouri = uploadedUrl;
        else if (messageType === "voice") audioUri = uploadedUrl;

        console.log(
          "✅ [send_message] MEDIA UPLOADED:",
          JSON.stringify(
            { messageType, url: uploadedUrl, room: roomUuid },
            null,
            2
          )
        );
      }

      console.log(`⏳ [send_message] Saving new general chat message to DB...`);
      const newMessage = new Message({
        roomUuid,
        message:
          textMessage ||
          (messageType === "image"
            ? "Sent a photo"
            : messageType === "video"
            ? "Sent a video"
            : messageType === "voice"
            ? "Sent a voice message"
            : messageType === "gif"
            ? "Sent a GIF"
            : "New message"),
        senderName: senderName || "User",
        senderId,
        receiverId,
        messageUuid,
        messageType,
        imageuri,
        videouri,
        audioUri,
        gifPreviewUrl: messageType === "gif" ? gifPreviewUrl || gifUrl || "" : "",
        duration,
        receiverProfilePicture,
        senderProfilePicture,
        timestamp: new Date(),
        isRead: false,
        replyTo: replyTo && replyTo.messageUuid ? replyTo : undefined,
      });

      try {
        await newMessage.save();
        console.log(`✅ [send_message] Message saved with ID: ${newMessage._id}`);
      } catch (saveErr) {
        // `messageUuid` is uniquely indexed, so a retry of a message that
        // actually got through lands here. It was DELIVERED — the ack was
        // just lost — so treat it as success and re-acknowledge.
        //
        // Previously this fell through to the generic catch and emitted
        // `message_error`, which told the client a delivered message had
        // failed: the sender saw a failure for a message the recipient
        // already had, and a retry could never clear it.
        if (saveErr?.code === 11000) {
          const already = await Message.findOne({ messageUuid });
          console.log(
            `↩️ [send_message] duplicate ${messageUuid} — re-acknowledging`
          );
          if (already) {
            // Re-emit the SAME event the first delivery would have sent,
            // to this socket only. The sender's optimistic entry then
            // reconciles through its existing `receive_message` handler,
            // so no new client-side event or listener is needed — and the
            // recipient, who already has the message, is not re-notified.
            socket.emit("receive_message", {
              uuid: already.messageUuid,
              message: already.message,
              senderName: already.senderName,
              senderId: already.senderId,
              timestamp: already.timestamp
                ? already.timestamp.toISOString()
                : new Date().toISOString(),
              messageType: already.messageType,
              imageuri: already.imageuri,
              gifPreviewUrl: already.gifPreviewUrl,
              videouri: already.videouri,
              audioUri: already.audioUri,
              duration: already.duration,
              senderProfilePicture: already.senderProfilePicture,
              receiverProfilePicture: already.receiverProfilePicture,
              replyTo: already.replyTo,
              status: "sent",
              reactions: already.reactions || [],
              isRequest: false,
              duplicate: true,
            });
          }
          return;
        }
        throw saveErr;
      }

      const isRequest = contactGate.status === "pending";

      const messageToSend = {
        uuid: messageUuid,
        message: newMessage.message,
        senderName: newMessage.senderName,
        senderId: newMessage.senderId,
        timestamp: newMessage.timestamp.toISOString(),
        messageType: newMessage.messageType,
        imageuri: newMessage.imageuri,
        gifPreviewUrl: newMessage.gifPreviewUrl,
        videouri: newMessage.videouri,
        audioUri: newMessage.audioUri,
        duration: newMessage.duration,
        senderProfilePicture: newMessage.senderProfilePicture,
        receiverProfilePicture: newMessage.receiverProfilePicture,
        replyTo: newMessage.replyTo,
        status: "sent",
        reactions: [],
        // Message Requests: true until the receiver replies or approves.
        isRequest,
      };


      io.to(roomUuid).emit("receive_message", messageToSend);
      console.log(
        `✅ [send_message] Broadcasted 'receive_message' to room: ${roomUuid}`
      );

      // Tell BOTH people's Messages lists straight away, before the (slow)
      // push below. This used to go to a room named after the bare user
      // id, which no socket ever joins (personal rooms are `user:<id>`),
      // and never to the sender at all — so a new chat did not show up in
      // Messages on either phone until the list was reloaded.
      try {
        const roomUnread = await Message.countDocuments({
          roomUuid,
          receiverId,
          isRead: false,
        });
        const latest = {
          roomUuid,
          lastMessage:
            newMessage.message ||
            (messageType !== "text" ? `Sent a ${messageType}` : ""),
          timestamp: newMessage.timestamp,
          senderId,
          senderName: newMessage.senderName,
          senderProfilePicture: newMessage.senderProfilePicture,
          receiverId,
          receiverName: data.receiverName || "",
          receiverProfilePicture: newMessage.receiverProfilePicture,
          isRequest,
        };
        io.to(userRoom(receiverId)).emit(`latest_msg_${receiverId}`, {
          ...latest,
          unreadCount: roomUnread,
          profilePicture: newMessage.senderProfilePicture,
        });
        io.to(userRoom(senderId)).emit(`latest_msg_${senderId}`, {
          ...latest,
          unreadCount: 0,
          profilePicture: newMessage.receiverProfilePicture,
        });
      } catch (latestErr) {
        console.error("❌ [send_message] inbox update failed:", latestErr);
      }

      if (isRequest) {
        // Receiver may not have this room open — surface it as a request
        // they can see from their Requests list too.
        io.to(userRoom(receiverId)).emit("message_request_received", {
          roomUuid,
          fromUserId: senderId,
          fromUserName: newMessage.senderName,
          preview: newMessage.message,
        });
      }

      try {
        let notificationBody = newMessage.message;
        if (messageType === "image") notificationBody = "Sent a photo";
        else if (messageType === "video") notificationBody = "Sent a video";
        else if (messageType === "voice")
          notificationBody = "Sent a voice message";

        await sendPushNotificationToUser(receiverId, {
          // A first message from someone new is still an ordinary chat in
          // the app: there is no separate Requests screen to send it to.
          title: senderName || "New Message",
          body: notificationBody,
          router: "/messages/chat",
          data: {
            type: "chat_message",
            isRequest,
            uuid: roomUuid,
            messageUuid,
            senderId,
            senderName: newMessage.senderName,
            receiverId,
            receiverName: data.receiverName || "",
            receiverProfilePicture: newMessage.receiverProfilePicture,
            senderProfilePicture: newMessage.receiverProfilePicture,
            messageType,
          },
          sound: "default",
        });

        console.log(
          `🔔 [send_message] Push notification sent to receiver: ${receiverId}`
        );
      } catch (notifErr) {
        console.error(
          "❌ [send_message] Failed to send push notification:",
          notifErr
        );
      }

      console.log(
        `⏳ [send_message] Calculating unread count for receiver: ${receiverId}...`
      );
      const unreadCount = await Message.countDocuments({
        receiverId,
        isRead: false,
      });

      io.to(roomUuid).emit("unread_update", {
        roomUuid,
        unreadCount,
        lastMessage: newMessage.message,
      });

      console.log(
        `✅ [send_message] Broadcasted 'unread_update' with count: ${unreadCount}`
      );
    } catch (err) {
      console.error(
        "❌ [send_message] Error processing voice/media message:",
        err
      );
      socket.emit("message_error", {
        messageUuid,
        error: "Media upload failed or message processing error",
      });
    }
  });

  socket.on(
    "edit_message",
    async ({ uuid, messageUuid, newMessage, userId: claimedUserId }) => {
      const userId = authUserId(socket, claimedUserId);
      if (!userId) return socket.emit("error", { message: "Access denied" });
      console.log(
        `📥 [edit_message] Received edit request for message: ${messageUuid} from user: ${userId}`
      );
      try {
        const msg = await Message.findOne({ messageUuid, senderId: userId });
        if (!msg) {
          console.error(
            `❌ [edit_message] Message not found or access denied.`
          );
          return socket.emit("error", { message: "Access denied" });
        }

        const minutesPassed =
          (Date.now() - new Date(msg.timestamp).getTime()) / 60000;
        if (minutesPassed > 60) {
          console.error(
            `❌ [edit_message] Time limit exceeded. (${minutesPassed.toFixed(
              2
            )} mins)`
          );
          return socket.emit("error", { message: "You can only edit a message within 1 hour of sending it." });
        }

        msg.message = newMessage.trim();
        msg.editedAt = new Date();
        await msg.save();

        io.to(msg.roomUuid || uuid).emit("message_edited", {
          uuid: messageUuid,
          newMessage: msg.message,
          edited: true,
        });
        console.log(
          `✅ [edit_message] Message edited and broadcasted successfully: ${messageUuid}`
        );
      } catch (err) {
        console.error("❌ [edit_message] Edit failed:", err);
      }
    }
  );

  socket.on("mark_messages_read", async ({ uuid, userId: claimedUserId } = {}) => {
    const userId = authUserId(socket, claimedUserId);
    if (!uuid || !userId) return;
    try {
      const result = await Message.updateMany(
        { roomUuid: uuid, receiverId: userId, isRead: false },
        { $set: { isRead: true, readAt: new Date(), deliveredAt: new Date() } }
      );
      if (result.modifiedCount > 0) {
        io.to(uuid).emit("messages_marked_read", {
          roomUuid: uuid,
          readerId: userId,
        });
        console.log(
          `📖 [mark_messages_read] Marked ${result.modifiedCount} message(s) read for ${userId} in ${uuid}`
        );
      }
    } catch (err) {
      console.error("❌ [mark_messages_read]", err);
    }
  });

  socket.on(
    "delete_message",
    async ({ uuid, messageUuid, userId: claimedUserId, forEveryone }) => {
      const userId = authUserId(socket, claimedUserId);
      if (!userId) return;
      try {
        const msg = await Message.findOne({ messageUuid });
        if (!msg) return;

        if (forEveryone) {
          if (String(msg.senderId) !== String(userId)) {
            return socket.emit("error", { message: "Only the sender can delete this for everyone." });
          }
          const minutesPassed = (Date.now() - new Date(msg.timestamp).getTime()) / 60000;
          if (minutesPassed > 60) {
            return socket.emit("error", {
              message: "You can only delete a message for everyone within 1 hour of sending it.",
            });
          }
          // Soft "tombstone" delete — keeps the row so the thread shows
          // "This message was deleted" instead of leaving a gap.
          msg.deletedForEveryone = true;
          msg.message = "";
          msg.imageuri = "";
          msg.videouri = "";
          msg.audioUri = "";
          msg.reactions = [];
          await msg.save();
          io.to(msg.roomUuid || uuid).emit("message_deleted", { uuid: messageUuid, forEveryone: true });
        } else {
          // "Delete for me" — any time, works for sender or receiver,
          // persists so it stays hidden across sessions/devices.
          if (!msg.hiddenFor.some((id) => String(id) === String(userId))) {
            msg.hiddenFor.push(String(userId));
            await msg.save();
          }
          socket.emit("message_deleted", { uuid: messageUuid, forEveryone: false });
        }
      } catch (err) {
        console.error("❌ [delete_message] Delete failed:", err);
      }
    }
  );

  // Add/replace/remove a reaction (one emoji per user per message).
  socket.on(
    "react_to_message",
    async ({ uuid, messageUuid, userId: claimedUserId, emoji }) => {
      const userId = authUserId(socket, claimedUserId);
      if (!userId || !messageUuid) return;
      try {
        const msg = await Message.findOne({ messageUuid });
        if (!msg) return;
        if (!(await canAccessRoom(userId, msg.roomUuid))) return;

        const existingIdx = msg.reactions.findIndex((r) => String(r.userId) === String(userId));
        let result;
        if (!emoji) {
          // Explicit removal.
          if (existingIdx !== -1) msg.reactions.splice(existingIdx, 1);
          result = "removed";
        } else if (existingIdx !== -1 && msg.reactions[existingIdx].emoji === emoji) {
          // Tapping the same emoji again clears it (toggle off).
          msg.reactions.splice(existingIdx, 1);
          result = "removed";
        } else if (existingIdx !== -1) {
          msg.reactions[existingIdx].emoji = emoji;
          result = "updated";
        } else {
          msg.reactions.push({ userId: String(userId), emoji });
          result = "added";
        }
        await msg.save();

        io.to(msg.roomUuid || uuid).emit("message_reaction", {
          uuid: messageUuid,
          reactions: msg.reactions,
          result,
        });
      } catch (err) {
        console.error("❌ [react_to_message] Failed:", err);
      }
    }
  );

  // Delivery receipt — fired by the recipient's client as soon as a
  // `receive_message` socket event actually reaches it (app open, in
  // foreground or background — not just when the thread is opened).
  socket.on("message_delivered", async ({ uuid, messageUuid, userId: claimedUserId } = {}) => {
    const userId = authUserId(socket, claimedUserId);
    if (!userId || !messageUuid) return;
    try {
      const msg = await Message.findOneAndUpdate(
        { messageUuid, receiverId: userId, deliveredAt: null },
        { $set: { deliveredAt: new Date() } },
        { new: true }
      );
      if (msg) {
        io.to(msg.roomUuid || uuid).emit("message_status", {
          uuid: messageUuid,
          status: msg.readAt ? "read" : "delivered",
        });
      }
    } catch (err) {
      console.error("❌ [message_delivered] Failed:", err);
    }
  });

  socket.on("typing", (data) => {
    if (!data?.uuid || !socket.rooms.has(data.uuid)) return; // only rooms you joined
    socket.to(data.uuid).emit("user_typing", {
      roomUuid: data.uuid,
      name: data.fullName,
      isTyping: true,
    });
  });

  socket.on("stop_typing", (data) => {
    if (!data?.uuid || !socket.rooms.has(data.uuid)) return;
    socket.to(data.uuid).emit("user_typing", {
      roomUuid: data.uuid,
      isTyping: false,
    });
  });
}

module.exports = { registerMessageSocketHandlers };
