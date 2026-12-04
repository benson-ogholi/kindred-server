const cron = require("node-cron");
const BotPostPacing = require("../../models/kokohor/BotPostPacing");

const BotSettings = require("../../models/kokohor/BotSettings");
const { runBotCycle, purgeBotsIfExpired } = require("../../utils/kokohor/botEngine");
const { processDueReplies } = require("../../utils/kokohor/botConversation");

/**
 * Two schedules for the bot engine.
 *
 * GENERATION ticks every minute and spends CREDITS rather than running a
 * whole mode's worth of work at once. Each tick adds `actionsPerHour / 60`
 * credits and performs however many whole actions have accrued, so:
 *
 *   x1   →   1 action  per hour
 *   x5   →   5 actions per hour
 *   x10  →  10 actions per hour
 *   x100 → 100 actions per hour (~1.67/min, never more than 4 in one tick)
 *
 * That is what keeps x100 smooth across the hour instead of 100 writes and
 * 100 OpenAI calls in one second. Changing the mode takes effect on the next
 * minute with no restart, because the rate is read from the database each
 * tick rather than baked into a cron expression.
 *
 * Credits are capped (MAX_BANKED_CREDITS) so an outage can't bank an hour of
 * work and then flood on restart.
 *
 * PURGE ticks hourly; the engine decides whether the 30-day window since
 * `botsDisabledAt` has actually elapsed.
 */

let generateTask = null;
let replyTask = null;
let purgeTask = null;

// A run that waits on OpenAI can outlast the one-minute interval, so ticks
// never overlap.
let generating = false;
let purging = false;

async function generationTick() {
  if (generating) {
    console.log("[botCron] previous generation still running — skipping tick");
    return;
  }
  generating = true;
  try {
    const settings = await BotSettings.getSettings();
    if (!settings.useBots) return;

    const perHour = BotSettings.ACTIONS_PER_HOUR[settings.frequencyMode] ?? 10;
    const maxPerTick = BotSettings.MAX_ACTIONS_PER_TICK;
    const maxBanked = BotSettings.MAX_BANKED_CREDITS;

    const credits = Math.min(
      (settings.actionCredits || 0) + perHour / 60,
      maxBanked
    );
    const budget = Math.min(Math.floor(credits), maxPerTick);

    if (budget < 1) {
      // Not due yet — bank the fraction and wait for the next minute.
      await BotSettings.updateOne({ key: "global" }, { $set: { actionCredits: credits } });
      return;
    }

    // Credits are spent BEFORE the work runs, so a crash mid-run can't cause
    // the same budget to be spent twice on the next tick.
    await BotSettings.updateOne(
      { key: "global" },
      { $set: { actionCredits: credits - budget } }
    );

    await runBotCycle({ actionBudget: budget });
  } catch (err) {
    console.error("[botCron] generation tick failed:", err.message);
  } finally {
    generating = false;
  }
}

/**
 * Conversational replies that have come due. Runs on its own minute tick,
 * independent of the generation budget: a reply a person is waiting for
 * should not have to compete with scheduled posting for credits.
 */
let replying = false;
async function replyTick() {
  if (replying) return;
  replying = true;
  try {
    await processDueReplies();
  } catch (err) {
    console.error("[botCron] reply tick failed:", err.message);
  } finally {
    replying = false;
  }
}

async function purgeTick() {
  if (purging) return;
  purging = true;
  try {
    const result = await purgeBotsIfExpired();
    if (!result.skipped && !result.error) {
      console.log("[botCron] purge executed:", result);
    }
    // Drop per-post pacing rows whose 5-minute window closed long ago.
    // Without this the collection gains a row per commented post forever.
    try {
      const swept = await BotPostPacing.sweep();
      if (swept) console.log(`[botCron] swept ${swept} stale pacing rows`);
    } catch (err) {
      console.error("[botCron] pacing sweep failed:", err.message);
    }
  } catch (err) {
    console.error("[botCron] purge tick failed:", err.message);
  } finally {
    purging = false;
  }
}

function startBotCrons() {
  if (generateTask && purgeTask) return { generateTask, purgeTask };
  generateTask = generateTask || cron.schedule("* * * * *", generationTick);
  replyTask = replyTask || cron.schedule("* * * * *", replyTick);
  purgeTask = purgeTask || cron.schedule("0 * * * *", purgeTick);
  console.log("[botCron] started (generation: per-minute credits, replies: per-minute, purge: hourly)");
  return { generateTask, purgeTask };
}

function stopBotCrons() {
  if (replyTask) {
    replyTask.stop();
    replyTask = null;
  }
  if (generateTask) {
    generateTask.stop();
    generateTask = null;
  }
  if (purgeTask) {
    purgeTask.stop();
    purgeTask = null;
  }
}

module.exports = { startBotCrons, stopBotCrons, generationTick, replyTick, purgeTick };
