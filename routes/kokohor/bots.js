const express = require("express");
const BotPostPacing = require("../../models/kokohor/BotPostPacing");
const router = express.Router();

const { protect } = require("../../middlewares/kokohor/authMiddleware");
const {
  isAuthorizedSender,
  requireAuthorizedSender,
} = require("../../utils/kokohor/authorizedSenders");

const BotSettings = require("../../models/kokohor/BotSettings");
const BotSettingsModel = BotSettings;
const { FREQUENCY_MODES } = require("../../models/kokohor/BotSettings");
const Trend = require("../../models/kokohor/Trend");
const BotTestRun = require("../../models/kokohor/BotTestRun");
const UnifiedContent = require("../../models/kokohor/UnifiedContent");
const {
  startRun,
  cancelRun,
  getActiveRun,
  ALLOWED_BATCH_SIZES,
  ACTION_TYPES,
} = require("../../utils/kokohor/botTestRunner");
const { providerStatus, PROVIDERS } = require("../../utils/kokohor/aiProvider");
const pacing = require("../../utils/kokohor/botPacing");
const {
  getCallSettings,
  invalidateCallSettingsCache,
} = require("../../utils/kokohor/callGate");
const featureFlags = require("../../utils/kokohor/featureFlags");
const {
  seedBots,
  runBotCycle,
  purgeBotsIfExpired,
  deleteBotAccountsOnly,
  PURGE_AFTER_DAYS,
} = require("../../utils/kokohor/botEngine");

/**
 * Bot engine and Trends.
 *
 * The `useBots` switch is restricted to the authorized admin emails, and that
 * restriction is enforced HERE rather than only in the app. The app also
 * hides the control, but the check that matters is this one: a client that
 * calls the endpoint directly with a valid token for any other account gets
 * a 403 regardless of what its UI shows.
 */

/** Progress shape the app renders — "47 out of 100" comes from here. */
const serializeRun = (run) => ({
  _id: run._id,
  total: run.total,
  completed: run.completed,
  succeeded: run.succeeded,
  skipped: run.skipped,
  failed: run.failed,
  status: run.status,
  types: run.types,
  pacingMs: run.pacingMs,
  targetContentId: run.targetContentId || null,
  fastMode: !!run.fastMode,
  windowMinutes: run.windowMinutes || null,
  currentActivity: run.currentActivity,
  cancelRequested: run.cancelRequested,
  startedBy: run.startedBy,
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
  error: run.error,
  progressLabel: `${run.completed} out of ${run.total}`,
  percent: run.total ? Math.round((run.completed / run.total) * 100) : 0,
  log: (run.log || []).slice(-25),
});

/* ───────────────────────────── trends (all users) ─────────────────────── */

/**
 * GET /api/v1/bots/trends
 * The trending board. Any authenticated user.
 */
router.get("/trends", protect, async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 10, 25);
    const { category } = req.query;

    const filter = { isActive: true, rank: { $gt: 0 } };
    if (category && category !== "all") filter.category = category;

    const trends = await Trend.find(filter)
      .sort({ rank: 1 })
      .limit(limit)
      .select("tag label category volume rank context region");

    res.json({
      success: true,
      trends: trends.map((t) => ({
        _id: t._id,
        tag: t.tag,
        label: t.label,
        hashtag: `#${t.label}`,
        category: t.category,
        volume: t.volume,
        rank: t.rank,
        context: t.context || null,
        region: t.region,
      })),
    });
  } catch (err) {
    console.error("[bots.trends]", err);
    res.status(500).json({ success: false, message: "Failed to load trends" });
  }
});

/* ──────────────────────── settings (read: admins only) ────────────────── */

/**
 * GET /api/v1/bots/settings
 * Any authenticated user may call this, but a non-admin only learns whether
 * they can manage the engine — never its configuration or statistics.
 */
router.get("/settings", protect, async (req, res) => {
  try {
    const canManage = isAuthorizedSender(req.user?.email);
    if (!canManage) {
      return res.json({ success: true, canManage: false });
    }

    const s = await BotSettings.getSettings();
    const daysUntilPurge = s.botsDisabledAt
      ? Math.max(
          0,
          PURGE_AFTER_DAYS -
            (Date.now() - new Date(s.botsDisabledAt).getTime()) /
              (24 * 60 * 60 * 1000)
        )
      : null;

    res.json({
      success: true,
      canManage: true,
      settings: {
        useBots: s.useBots,
        frequencyMode: s.frequencyMode,
        postsPerRun: s.postsPerRun,
        commentsPerRun: s.commentsPerRun,
        actionsPerHour:
          require("../../models/kokohor/BotSettings").ACTIONS_PER_HOUR[
            s.frequencyMode
          ] || null,
        botsDisabledAt: s.botsDisabledAt,
        lastActiveAt: s.lastActiveAt,
        lastRunAt: s.lastRunAt,
        lastPurgeAt: s.lastPurgeAt,
        seededAt: s.seededAt,
        lastToggledBy: s.lastToggledBy,
        daysUntilPurge:
          daysUntilPurge === null ? null : Number(daysUntilPurge.toFixed(1)),
        purgeAfterDays: PURGE_AFTER_DAYS,
        botProvider: s.botProvider || "grok",
        postSpacing: s.postSpacing || "x1_5",
        callsEnabled: s.callsEnabled !== false,
        callsDisabledMessage: s.callsDisabledMessage,
        callsToggledBy: s.callsToggledBy,
        postSpacingPresets: Object.entries(
          BotSettingsModel.POST_SPACING_PRESETS || {}
        ).map(([key, v]) => ({ key, label: v.label })),
        // The global floors, so the admin screen can show real ETAs.
        pacing: pacing.snapshot(),
        // Which provider will actually answer, which keys are present, and
        // the model each would use — so the admin screen can show the
        // truth rather than just the stored preference.
        provider: providerStatus(s.botProvider),
        openaiConfigured: Boolean(process.env.OPENAI_API_KEY),
        // Options the admin test-runner screen renders.
        testRunner: {
          batchSizes: ALLOWED_BATCH_SIZES,
          actionTypes: ACTION_TYPES,
        },
        stats: s.stats,
      },
    });
  } catch (err) {
    console.error("[bots.getSettings]", err);
    res.status(500).json({ success: false, message: "Failed to load settings" });
  }
});

/* ────────────────── everything below: authorized admins only ─────────── */

/**
 * PATCH /api/v1/bots/settings
 * Flip `useBots` and adjust the schedule.
 */
router.patch("/settings", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const {
      useBots,
      frequencyMode,
      postsPerRun,
      commentsPerRun,
      botProvider,
      postSpacing,
    } = req.body || {};
    const s = await BotSettings.getSettings();

    if (frequencyMode !== undefined) {
      if (!FREQUENCY_MODES.includes(frequencyMode)) {
        return res.status(400).json({
          success: false,
          message: `frequencyMode must be one of ${FREQUENCY_MODES.join(", ")}`,
        });
      }
      s.frequencyMode = frequencyMode;
    }

    if (postsPerRun !== undefined) {
      const n = Number(postsPerRun);
      if (!Number.isInteger(n) || n < 1 || n > 10) {
        return res.status(400).json({
          success: false,
          message: "postsPerRun must be a whole number between 1 and 10",
        });
      }
      s.postsPerRun = n;
    }

    if (commentsPerRun !== undefined) {
      const n = Number(commentsPerRun);
      if (!Number.isInteger(n) || n < 0 || n > 10) {
        return res.status(400).json({
          success: false,
          message: "commentsPerRun must be a whole number between 0 and 10",
        });
      }
      s.commentsPerRun = n;
    }

    if (botProvider !== undefined) {
      if (!PROVIDERS.includes(botProvider)) {
        return res.status(400).json({
          success: false,
          message: `botProvider must be one of ${PROVIDERS.join(", ")}`,
        });
      }
      s.botProvider = botProvider;
    }

    if (postSpacing !== undefined) {
      const presets = Object.keys(BotSettingsModel.POST_SPACING_PRESETS || {});
      if (!presets.includes(postSpacing)) {
        return res.status(400).json({
          success: false,
          message: `postSpacing must be one of ${presets.join(", ")}`,
        });
      }
      s.postSpacing = postSpacing;
    }

    if (useBots !== undefined) {
      const next = Boolean(useBots);
      if (next !== s.useBots) {
        s.useBots = next;
        // The purge clock starts when bots go off and is cleared the moment
        // they come back on — so a brief disable doesn't leave a timer armed.
        s.botsDisabledAt = next ? null : new Date();
        if (next) s.lastActiveAt = new Date();
        s.lastToggledBy = req.user.email;
      }
    }

    await s.save();

    res.json({
      success: true,
      settings: {
        useBots: s.useBots,
        frequencyMode: s.frequencyMode,
        postsPerRun: s.postsPerRun,
        commentsPerRun: s.commentsPerRun,
        botProvider: s.botProvider,
        postSpacing: s.postSpacing,
        provider: providerStatus(s.botProvider),
        botsDisabledAt: s.botsDisabledAt,
        lastToggledBy: s.lastToggledBy,
      },
    });
  } catch (err) {
    console.error("[bots.updateSettings]", err);
    res.status(500).json({ success: false, message: "Failed to update settings" });
  }
});

/**
 * POST /api/v1/bots/seed
 * Creates or refreshes the 27 bot accounts. Idempotent.
 */
router.post("/seed", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const result = await seedBots();
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[bots.seed]", err);
    res.status(500).json({ success: false, message: "Failed to seed bots" });
  }
});

/**
 * POST /api/v1/bots/run
 * Runs one generation cycle immediately, ignoring the schedule. Useful for
 * verifying the engine without waiting for a tick.
 */
router.post("/run", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const result = await runBotCycle({ force: true });
    res.json({ success: !result.error, ...result });
  } catch (err) {
    console.error("[bots.run]", err);
    res.status(500).json({ success: false, message: "Failed to run bot cycle" });
  }
});

/**
 * POST /api/v1/bots/delete-accounts
 * Deletes the bot ACCOUNTS but keeps everything they posted, with author
 * name and avatar frozen onto each item so nothing renders blank. This is
 * the safe counterpart to /purge, which removes the content too.
 */
router.post(
  "/delete-accounts",
  protect,
  requireAuthorizedSender,
  async (req, res) => {
    try {
      if (req.body?.confirm !== "DELETE_BOT_ACCOUNTS") {
        return res.status(400).json({
          success: false,
          message:
            'This deletes the bot accounts but keeps their posts. Send { "confirm": "DELETE_BOT_ACCOUNTS" } to proceed.',
        });
      }
      const result = await deleteBotAccountsOnly();
      res.json({ success: !result.error, ...result });
    } catch (err) {
      console.error("[bots.deleteAccounts]", err);
      res
        .status(500)
        .json({ success: false, message: "Failed to delete bot accounts" });
    }
  }
);

/**
 * POST /api/v1/bots/purge
 * Deletes every bot and everything they created. Requires an explicit
 * `confirm: "DELETE_ALL_BOTS"` body, because the normal path for this is the
 * scheduled 30-day job and a stray call here is unrecoverable.
 */
router.post("/purge", protect, requireAuthorizedSender, async (req, res) => {
  try {
    if (req.body?.confirm !== "DELETE_ALL_BOTS") {
      return res.status(400).json({
        success: false,
        message:
          'This permanently deletes all bot accounts and their posts. Send { "confirm": "DELETE_ALL_BOTS" } to proceed.',
      });
    }
    const result = await purgeBotsIfExpired({ force: true });
    res.json({ success: !result.error, ...result });
  } catch (err) {
    console.error("[bots.purge]", err);
    res.status(500).json({ success: false, message: "Failed to purge bots" });
  }
});

/* ───────────────────────────── feature toggles ────────────────────────── */

/**
 * GET /api/v1/bots/features
 * Any signed-in user: the app needs the flags to hide disabled entry
 * points. Returns a plain { key: boolean } map, plus the labelled list
 * when the caller may manage them.
 */
router.get("/features", protect, async (req, res) => {
  try {
    const flags = await featureFlags.getFlags();
    const canManage = isAuthorizedSender(req.user?.email);
    res.json({
      success: true,
      features: flags,
      canManage,
      ...(canManage ? { catalog: await featureFlags.describeFlags() } : {}),
    });
  } catch (err) {
    console.error("[bots.getFeatures]", err);
    // Fail open: a read failure must not black out the UI.
    res.json({ success: true, features: {}, canManage: false });
  }
});

/**
 * PATCH /api/v1/bots/features
 * Admin only. Body: { features: { calls: false, polls: true } }
 * Unknown keys are rejected rather than silently stored.
 */
router.patch("/features", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const incoming = req.body?.features;
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
      return res.status(400).json({
        success: false,
        message: "features must be an object of { key: boolean }",
      });
    }

    const unknown = Object.keys(incoming).filter(
      (k) => !featureFlags.FEATURE_KEYS.includes(k)
    );
    if (unknown.length) {
      return res.status(400).json({
        success: false,
        message: `Unknown feature(s): ${unknown.join(", ")}. Valid keys: ${featureFlags.FEATURE_KEYS.join(", ")}`,
      });
    }
    const nonBool = Object.entries(incoming).filter(
      ([, v]) => typeof v !== "boolean"
    );
    if (nonBool.length) {
      return res.status(400).json({
        success: false,
        message: `Feature values must be true or false (${nonBool.map(([k]) => k).join(", ")})`,
      });
    }

    const s = await BotSettings.getSettings();
    const merged = { ...featureFlags.normalize(s.features), ...incoming };
    s.features = merged;
    s.featuresToggledBy = req.user.email;
    s.featuresToggledAt = new Date();
    // Mixed paths need an explicit mark or Mongoose will not persist them.
    s.markModified("features");
    await s.save();

    featureFlags.invalidateCache();
    invalidateCallSettingsCache();

    // Push to open apps so a toggle takes effect without a restart.
    const io = req.app.get("io");
    if (io) io.emit("kokohor-features", { features: merged });

    const changed = Object.entries(incoming)
      .map(([k, v]) => `${k}=${v ? "on" : "off"}`)
      .join(", ");
    console.log(`🎛️ [features] ${req.user.email} set ${changed}`);

    res.json({
      success: true,
      features: merged,
      catalog: await featureFlags.describeFlags(),
    });
  } catch (err) {
    console.error("[bots.setFeatures]", err);
    res.status(500).json({ success: false, message: "Failed to update features" });
  }
});

/* ─────────────────────────── calls kill-switch ────────────────────────── */

/**
 * GET /api/v1/bots/call-settings
 * Readable by ANY signed-in user — the app needs it to hide call buttons.
 * Only the flag and the notice are exposed, never who toggled it.
 */
router.get("/call-settings", protect, async (req, res) => {
  try {
    const { callsEnabled, message } = await getCallSettings();
    res.json({ success: true, callsEnabled, message });
  } catch (err) {
    console.error("[bots.callSettings]", err);
    // Fail open — a settings read failure shouldn't hide the call button.
    res.json({ success: true, callsEnabled: true, message: null });
  }
});

/**
 * PATCH /api/v1/bots/call-settings
 * Admin only. Turns calling on or off app-wide, effective immediately.
 */
router.patch(
  "/call-settings",
  protect,
  requireAuthorizedSender,
  async (req, res) => {
    try {
      const { callsEnabled, message } = req.body || {};
      if (typeof callsEnabled !== "boolean") {
        return res
          .status(400)
          .json({ success: false, message: "callsEnabled must be true or false" });
      }

      const s = await BotSettings.getSettings();
      s.callsEnabled = callsEnabled;
      if (typeof message === "string" && message.trim()) {
        s.callsDisabledMessage = message.trim().slice(0, 300);
      }
      s.callsToggledBy = req.user.email;
      s.callsToggledAt = new Date();
      await s.save();

      // The gate caches for a few seconds; clear it so the change is live
      // now rather than after the next expiry.
      invalidateCallSettingsCache();

      // Tell connected clients immediately so open apps update without a
      // restart, and anyone mid-call learns why it is ending.
      const io = req.app.get("io");
      if (io) {
        io.emit("kokohor-call-settings", {
          callsEnabled: s.callsEnabled,
          message: s.callsDisabledMessage,
        });
      }

      console.log(
        `📞 [calls] ${req.user.email} turned calling ${callsEnabled ? "ON" : "OFF"}`
      );
      res.json({
        success: true,
        callsEnabled: s.callsEnabled,
        message: s.callsDisabledMessage,
        toggledBy: s.callsToggledBy,
        toggledAt: s.callsToggledAt,
      });
    } catch (err) {
      console.error("[bots.setCallSettings]", err);
      res
        .status(500)
        .json({ success: false, message: "Failed to update call settings" });
    }
  }
);

/* ────────────────────────── admin test runner ─────────────────────────── */

/**
 * Batched bot activity, performed one item at a time with live progress.
 * Every endpoint here is behind requireAuthorizedSender — the same
 * two-account list as the rest of the bot controls, enforced server-side.
 */

/**
 * POST /api/v1/bots/test-run
 * Starts a run. Returns immediately; the work continues in the background
 * and the app polls GET /test-run/:id for progress.
 */
router.post("/test-run", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const { total, types, pacingMs } = req.body || {};
    const n = Number(total);

    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      return res.status(400).json({
        success: false,
        message: `total must be a whole number between 1 and 1000 (suggested: ${ALLOWED_BATCH_SIZES.join(", ")})`,
      });
    }

    const result = await startRun({
      total: n,
      types,
      pacingMs,
      startedBy: req.user.email,
    });
    if (result.error) {
      return res.status(409).json({
        success: false,
        message: result.error,
        run: result.run ? serializeRun(result.run) : undefined,
      });
    }

    console.log(
      `[bots.testRun] ${req.user.email} started ${n} items (${result.run.types.join(", ")})`
    );
    res.json({ success: true, run: serializeRun(result.run) });
  } catch (err) {
    console.error("[bots.testRun]", err);
    res.status(500).json({ success: false, message: "Failed to start test run" });
  }
});

/**
 * POST /api/v1/bots/comment-campaign
 * Adds N bot comments to ONE post, spread across a time window.
 *
 * Reuses the test-runner machinery, so progress is polled from the same
 * GET /test-run endpoints and the same stop button works.
 */
router.post(
  "/comment-campaign",
  protect,
  requireAuthorizedSender,
  async (req, res) => {
    try {
      const {
        contentId,
        total,
        windowMinutes = 60,
        fastMode = false,
      } = req.body || {};
      const n = Number(total);
      const win = Number(windowMinutes);
      const fast = fastMode === true || fastMode === "true";

      if (!contentId) {
        return res
          .status(400)
          .json({ success: false, message: "contentId is required" });
      }
      if (!Number.isInteger(n) || n < 1 || n > 250) {
        return res.status(400).json({
          success: false,
          message: "total must be a whole number between 1 and 250",
        });
      }
      if (!Number.isFinite(win) || win < 1 || win > 1440) {
        return res.status(400).json({
          success: false,
          message: "windowMinutes must be between 1 and 1440 (24 hours)",
        });
      }

      const target = await UnifiedContent.findById(contentId).select(
        "_id type title body"
      );
      if (!target) {
        return res
          .status(404)
          .json({ success: false, message: "Post not found" });
      }

      // Every comment in a campaign lands on the SAME post, so the
      // 5-minute per-post floor caps how many can fit in the window.
      // Without this check the run would accept 100-in-an-hour, then
      // stall after 12 and look broken. Say so up front instead.
      if (!fast) {
        const floorMs = BotPostPacing.MIN_GAP_MS;
        const maxUnderFloor = Math.floor((win * 60 * 1000) / floorMs) + 1;
        if (n > maxUnderFloor) {
          const minutesNeeded = Math.ceil(((n - 1) * floorMs) / 60000);
          return res.status(400).json({
            success: false,
            message:
              `The 5-minute gap between comments on one post allows at most ` +
              `${maxUnderFloor} comment${maxUnderFloor === 1 ? "" : "s"} in ` +
              `${win} minute${win === 1 ? "" : "s"}. Either widen the window to ` +
              `${minutesNeeded} minutes, lower the total to ${maxUnderFloor}, ` +
              `or set fastMode to test without the floor.`,
            maxUnderFloor,
            minutesNeeded,
            floorSeconds: floorMs / 1000,
          });
        }
      }

      const result = await startRun({
        total: n,
        startedBy: req.user.email,
        targetContentId: target._id,
        windowMinutes: win,
        fastMode: fast,
      });
      if (result.error) {
        return res.status(409).json({
          success: false,
          message: result.error,
          run: result.run ? serializeRun(result.run) : undefined,
        });
      }

      console.log(
        `[bots.campaign] ${req.user.email} queued ${n} comments on ${target._id} over ${win}m (~1 every ${Math.round(
          result.run.pacingMs / 1000
        )}s)`
      );
      res.json({
        success: true,
        run: serializeRun(result.run),
        target: { _id: target._id, title: target.title || "", type: target.type },
        // The comment floor (1–5 min) applies to campaigns too, so a tight
        // window cannot actually be met — report the honest estimate.
        estimate: pacing.estimateDuration("comment", n),
      });
    } catch (err) {
      console.error("[bots.commentCampaign]", err);
      res
        .status(500)
        .json({ success: false, message: "Failed to start comment campaign" });
    }
  }
);

/**
 * GET /api/v1/bots/test-run/:id
 * Live progress. Polled by the app roughly once a second while running.
 */
router.get("/test-run/:id", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const run = await BotTestRun.findById(req.params.id);
    if (!run) {
      return res.status(404).json({ success: false, message: "Run not found" });
    }
    res.json({ success: true, run: serializeRun(run) });
  } catch (err) {
    console.error("[bots.testRunProgress]", err);
    res.status(500).json({ success: false, message: "Failed to load run" });
  }
});

/**
 * GET /api/v1/bots/test-run
 * The run currently in progress, if any — so reopening the screen
 * reattaches to a run already under way instead of losing it.
 */
router.get("/test-run", protect, requireAuthorizedSender, async (req, res) => {
  try {
    const run = await getActiveRun();
    res.json({ success: true, run: run ? serializeRun(run) : null });
  } catch (err) {
    console.error("[bots.activeTestRun]", err);
    res.status(500).json({ success: false, message: "Failed to load run" });
  }
});

/**
 * POST /api/v1/bots/test-run/:id/cancel
 * Stops after the current item rather than aborting mid-write.
 */
router.post(
  "/test-run/:id/cancel",
  protect,
  requireAuthorizedSender,
  async (req, res) => {
    try {
      const result = await cancelRun(req.params.id);
      if (result.error) {
        return res.status(404).json({ success: false, message: result.error });
      }
      res.json({
        success: true,
        alreadyFinished: Boolean(result.alreadyFinished),
        run: serializeRun(result.run),
      });
    } catch (err) {
      console.error("[bots.cancelTestRun]", err);
      res.status(500).json({ success: false, message: "Failed to cancel run" });
    }
  }
);

module.exports = router;
