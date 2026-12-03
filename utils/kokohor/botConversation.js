const User = require("../../models/kokohor/User");
const UnifiedContent = require("../../models/kokohor/UnifiedContent");
const BotSettings = require("../../models/kokohor/BotSettings");
const BotReplyTask = require("../../models/kokohor/BotReplyTask");
const { fullRoster, commentFallbacks } = require("./botRoster");
const { analyzeItem, commentMatchesTopic } = require("./botTopics");
const { humanizeTypos } = require("./humanize");
const { chatCompletion } = require("./aiProvider");

/**
 * Conversational replies: when a person answers a bot, the bot answers back
 * — a minute or five later, in context, once.
 *
 * Why a queue and not a timer: a setTimeout dies with the process, so a
 * deploy or a crash would silently drop every pending reply. Tasks live in
 * the database with a `dueAt`, and a worker sweeps them each minute.
 *
 * Loop safety has three parts, because two bots or an enthusiastic user can
 * otherwise keep an exchange going forever:
 *   - MAX_TURNS_PER_THREAD caps how deep one exchange goes.
 *   - `humanCommentKey` is unique, so the same human message can never
 *     schedule two replies even if the hook fires twice.
 *   - Bot-authored comments never schedule anything, so bots cannot talk to
 *     each other in a thread.
 */

const MIN_DELAY_MS = 60 * 1000;   // 1 minute
const MAX_DELAY_MS = 300 * 1000;  // 5 minutes
const MAX_TURNS_PER_THREAD = 3;
const MAX_ATTEMPTS = 3;
const WORKER_BATCH = 10;

function randomDelay() {
  return MIN_DELAY_MS + Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS));
}

/**
 * Called after a human adds a comment. Decides whether a bot should answer
 * and, if so, queues it. Never throws — a failure here must not break
 * commenting.
 *
 * `comment` is the freshly pushed subdocument; `content` the parent item.
 */
async function maybeScheduleBotReply({ content, comment, authorId }) {
  try {
    const settings = await BotSettings.getSettings();
    if (!settings.useBots) return null;

    // Only humans trigger a reply. Without this, two bots in one thread
    // would answer each other indefinitely.
    const author = await User.findById(authorId).select("isBot");
    if (!author || author.isBot) return null;

    const text = String(comment?.text || "").trim();
    if (text.length < 2) return null;

    // Who is being answered? A reply to a specific comment targets its
    // author; a top-level comment targets the post's author.
    let targetId = null;
    let botCommentText = "";

    if (comment.parent) {
      const parentComment = (content.comments || []).find(
        (c) => String(c._id || c.id) === String(comment.parent)
      );
      if (parentComment) {
        targetId = parentComment.author;
        botCommentText = parentComment.text || "";
      }
    }
    if (!targetId) {
      targetId = content.author;
      botCommentText = content.body || content.title || "";
    }
    if (!targetId) return null;

    const target = await User.findById(targetId).select("isBot botPersona email");
    if (!target || !target.isBot) return null; // they weren't talking to a bot

    // One exchange = one human and one bot under one item.
    const threadKey = `${content._id}:${target._id}:${authorId}`;

    const priorTurns = await BotReplyTask.countDocuments({ threadKey });
    if (priorTurns >= MAX_TURNS_PER_THREAD) {
      console.log(`[botConversation] thread ${threadKey} at turn cap — not replying`);
      return null;
    }

    const humanCommentKey = `${content._id}:${comment._id || comment.id}`;

    const task = await BotReplyTask.create({
      contentId: content._id,
      botId: target._id,
      humanId: authorId,
      botCommentText: String(botCommentText).slice(0, 600),
      humanCommentText: text.slice(0, 600),
      humanCommentKey,
      threadKey,
      turn: priorTurns + 1,
      dueAt: new Date(Date.now() + randomDelay()),
    });

    console.log(
      `[botConversation] queued reply (turn ${task.turn}) in ~${Math.round(
        (task.dueAt - Date.now()) / 1000
      )}s`
    );
    return task;
  } catch (err) {
    // A duplicate key means the hook ran twice for one comment — exactly
    // what the unique index is there to prevent, so it is not an error.
    if (err?.code === 11000) return null;
    console.error("[botConversation] scheduling failed:", err?.message || err);
    return null;
  }
}

/** Builds the bot's answer, in the context of the whole exchange. */
async function composeReply(task, botProfile, item, settings) {
  const persona = botProfile?.persona || "news";
  const analysis = analyzeItem(item);
  const fallback = pickReplyFallback(persona, analysis);

  const res = await chatCompletion({
    preferred: settings?.botProvider || "grok",
    system:
      "You are a Nigerian person replying in a social media thread. You answer the person directly, in a warm, natural, everyday Nigerian voice. Output only the reply text.",
    user: `You are ${botProfile ? `${botProfile.firstName} ${botProfile.lastName}` : "a Nigerian user"}${
      botProfile?.tribe ? ` (${botProfile.tribe})` : ""
    }, ${botProfile?.voice || "a friendly Nigerian"}.

The original ${item.type === "poll" ? "poll" : "post"} said: "${(item.body || item.title || "").slice(0, 300)}"
${task.botCommentText ? `You had commented: "${task.botCommentText}"` : ""}
A person has just replied to you: "${task.humanCommentText}"

Write your reply to that person.

Rules:
- Answer what THEY actually said. Be specific to their words, not generic.
- Under 140 characters. Conversational, like a real reply, not a speech.
- Everyday Nigerian English. A little Pidgin is fine if it suits your voice; keep it readable.
- Topic is ${analysis.topic}${analysis.serious ? " and the item is serious — be gentle and supportive" : ""}. Stay on it.
- No politics, no betting talk unless the topic is sports, no real named people.
- No hashtags. Never mention being an AI or a bot.
- Output only the reply.`,
    temperature: 0.9,
    maxTokens: 80,
  });

  if (res.ok) {
    const raw = res.text.trim().replace(/^["“]|["”]$/g, "").trim();
    // The same topic guard the rest of the engine uses — a reply that
    // wandered off subject is discarded for the on-topic canned line.
    if (raw.length >= 2 && raw.length <= 240 && commentMatchesTopic(raw, analysis)) {
      return { text: raw, source: res.provider };
    }
  }
  return { text: fallback, source: "fallback" };
}

/** Conversational fallbacks — replies, not statements. */
const REPLY_FALLBACKS = {
  serious: [
    "Thank you for saying that. Sending strength.",
    "I hear you. Take it easy on yourself.",
    "That means a lot. Stay strong.",
  ],
  general: [
    "You get point o. I never look am that way.",
    "Ah, you don talk am finish. Nothing to add.",
    "True talk. Thanks for replying.",
    "Omo you're right sha. Fair point.",
    "I dey feel you on this one.",
    "Na so e be. You said it well.",
  ],
};

function pickReplyFallback(persona, analysis) {
  const pool = analysis.serious
    ? REPLY_FALLBACKS.serious
    : [...REPLY_FALLBACKS.general, ...commentFallbacks(persona).slice(0, 2)];
  return pool[Math.floor(Math.random() * pool.length)];
}

/**
 * Sends one due reply. Returns a short status string for the worker log.
 */
async function sendReply(task) {
  const settings = await BotSettings.getSettings();
  if (!settings.useBots) {
    task.status = "skipped";
    task.error = "bots disabled";
    await task.save();
    return "skipped (bots off)";
  }

  const item = await UnifiedContent.findById(task.contentId);
  if (!item) {
    task.status = "skipped";
    task.error = "item deleted";
    await task.save();
    return "skipped (item gone)";
  }

  const bot = await User.findById(task.botId).select("_id email botPersona isBot");
  if (!bot || !bot.isBot) {
    task.status = "skipped";
    task.error = "bot account gone";
    await task.save();
    return "skipped (bot gone)";
  }

  const profile = fullRoster().find((b) => b.email === bot.email);
  const { text, source } = await composeReply(task, profile, item, settings);

  // Don't repeat something already said in this thread.
  const existing = new Set(
    (item.comments || []).map((c) =>
      String(c.text || "").toLowerCase().replace(/[^\w\s]/g, "").trim()
    )
  );
  const normalized = text.toLowerCase().replace(/[^\w\s]/g, "").trim();
  if (existing.has(normalized)) {
    task.status = "skipped";
    task.error = "duplicate reply";
    await task.save();
    return "skipped (duplicate)";
  }

  await UnifiedContent.updateOne(
    { _id: item._id },
    {
      $push: {
        comments: {
          author: bot._id,
          // Typos last, after the duplicate check — same ordering the rest
          // of the engine uses.
          text: humanizeTypos(text),
          parent: null,
          mentions: [task.humanId],
          createdAt: new Date(),
        },
      },
    }
  );

  task.status = "sent";
  task.sentAt = new Date();
  await task.save();

  await BotSettings.updateOne(
    { key: "global" },
    { $inc: { "stats.commentsCreated": 1 } }
  );

  return `sent (${source})`;
}

/**
 * Worker tick: sends every reply that has come due. Called each minute by
 * the cron. Processes a bounded batch so a backlog can't stall the tick.
 */
async function processDueReplies() {
  try {
    const due = await BotReplyTask.find({
      status: "pending",
      dueAt: { $lte: new Date() },
      attempts: { $lt: MAX_ATTEMPTS },
    })
      .sort({ dueAt: 1 })
      .limit(WORKER_BATCH);

    if (!due.length) return { processed: 0 };

    let sent = 0;
    for (const task of due) {
      // Claim it first so a second worker can't pick up the same task.
      task.attempts += 1;
      await task.save();
      try {
        const status = await sendReply(task);
        if (status.startsWith("sent")) sent += 1;
      } catch (err) {
        task.error = err?.message || "send failed";
        if (task.attempts >= MAX_ATTEMPTS) task.status = "failed";
        await task.save();
        console.error("[botConversation] reply failed:", err?.message || err);
      }
    }
    if (sent) console.log(`[botConversation] sent ${sent} reply(ies)`);
    return { processed: due.length, sent };
  } catch (err) {
    console.error("[botConversation] worker tick failed:", err?.message || err);
    return { error: err?.message };
  }
}

module.exports = {
  maybeScheduleBotReply,
  processDueReplies,
  MIN_DELAY_MS,
  MAX_DELAY_MS,
  MAX_TURNS_PER_THREAD,
};
