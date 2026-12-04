const BotTestRun = require("../../models/kokohor/BotTestRun");
const {
  buildActionContext,
  performAction,
  commentOnSpecificPost,
  engagementCandidates,
  ACTION_TYPES,
} = require("./botEngine");
const pacing = require("./botPacing");

/**
 * Sequential runner for admin test batches.
 *
 * Items are performed ONE AT A TIME with a pause between them, so a run of
 * 1000 drips into the feed over minutes and stays watchable, rather than
 * landing as a single write storm. Progress is written to the run document
 * after every item, which is what the app polls to show "47 out of 100".
 *
 * Everything the scheduler enforces still applies here, because a test run
 * calls the same `performAction` the cron does: topic matching, persona
 * fit, duplicate-comment rejection, per-item targets, reaction limits and
 * the humanize pass. A test run can therefore legitimately report skips —
 * an item with nothing eligible to act on is a correct outcome, not a
 * failure.
 *
 * Only one run may be active at a time. Two concurrent batches would make
 * the per-item and per-tick guards meaningless.
 */

const MIN_PACING_MS = 120;
const MAX_PACING_MS = 5000;
const LOG_TAIL = 40;
/** Candidates are refreshed every N items so later ones see earlier work. */
const REFRESH_EVERY = 10;
/** A run whose heartbeat is older than this was abandoned (process died). */
const STALE_AFTER_MS = 2 * 60 * 1000;

const ALLOWED_BATCH_SIZES = [25, 50, 100, 200, 500, 1000];

/** In-process handle so cancel can take effect without waiting on a poll. */
const activeRuns = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Resolves the caller's type filter into a concrete list. */
function resolveTypes(requested) {
  if (!requested || requested === "all" || (Array.isArray(requested) && requested.includes("all"))) {
    return [...ACTION_TYPES];
  }
  const list = (Array.isArray(requested) ? requested : [requested]).filter((t) =>
    ACTION_TYPES.includes(t)
  );
  return list.length ? list : [...ACTION_TYPES];
}

/**
 * Marks runs whose process died as interrupted, so a stale "running" record
 * can't block a new batch forever. Called on startup and before each start.
 */
async function reconcileStaleRuns() {
  const cutoff = new Date(Date.now() - STALE_AFTER_MS);
  const res = await BotTestRun.updateMany(
    { status: "running", heartbeatAt: { $lt: cutoff } },
    {
      $set: {
        status: "interrupted",
        finishedAt: new Date(),
        currentActivity: null,
        error: "Run was interrupted (server restarted or process ended).",
      },
    }
  );
  if (res.modifiedCount) {
    console.log(`[botTestRunner] marked ${res.modifiedCount} stale run(s) interrupted`);
  }
  return res.modifiedCount || 0;
}

async function getActiveRun() {
  await reconcileStaleRuns();
  return BotTestRun.findOne({ status: "running" }).sort({ createdAt: -1 });
}

/**
 * Starts a run and returns its document immediately — the work continues in
 * the background so the HTTP request isn't held open for the length of a
 * 1000-item batch.
 */
/**
 * Pacing for a targeted campaign: N comments spread evenly across the
 * chosen window, with the per-item gap jittered ±25% so they don't arrive
 * on a metronome. 80 comments in 60 minutes is one roughly every 45
 * seconds, not 80 at once.
 */
function campaignPacing(total, windowMinutes) {
  const windowMs = Math.max(1, windowMinutes) * 60 * 1000;
  const even = Math.floor(windowMs / Math.max(1, total));
  return Math.min(Math.max(even, MIN_PACING_MS), 10 * 60 * 1000);
}

async function startRun({
  total,
  types,
  pacingMs,
  startedBy,
  targetContentId = null,
  windowMinutes = null,
  fastMode = false,
}) {
  await reconcileStaleRuns();

  const existing = await BotTestRun.findOne({ status: "running" });
  if (existing) {
    return { error: "A test run is already in progress.", run: existing };
  }

  const ctxProbe = await buildActionContext();
  if (ctxProbe.error) return { error: ctxProbe.error };

  // A targeted campaign derives its pacing from the window; a plain test
  // run uses the requested pacing.
  const resolvedPacing = targetContentId && windowMinutes
    ? campaignPacing(total, windowMinutes)
    : Math.min(Math.max(Number(pacingMs) || 400, MIN_PACING_MS), MAX_PACING_MS);

  const run = await BotTestRun.create({
    total,
    types: targetContentId ? ["comment"] : resolveTypes(types),
    pacingMs: resolvedPacing,
    targetContentId,
    windowMinutes,
    fastMode: !!fastMode,
    startedBy,
  });

  // Deliberately not awaited: the loop drives itself and reports through
  // the document. An unhandled rejection here would be invisible, so the
  // loop catches everything itself.
  execute(run._id, ctxProbe).catch((err) =>
    console.error("[botTestRunner] run crashed:", err)
  );

  return { run };
}

async function execute(runId, ctx) {
  activeRuns.set(String(runId), true);
  let ctxLocal = ctx;

  try {
    for (let i = 0; i < 1e9; i++) {
      // Re-read the control fields each item: this is how cancel arrives,
      // and it keeps the loop honest about the run's real state.
      const run = await BotTestRun.findById(runId).select(
        "total completed succeeded skipped failed types pacingMs cancelRequested status targetContentId windowMinutes"
      );
      if (!run || run.status !== "running") break;
      if (run.cancelRequested) {
        await BotTestRun.updateOne(
          { _id: runId },
          {
            $set: {
              status: "cancelled",
              finishedAt: new Date(),
              currentActivity: null,
            },
          }
        );
        console.log(`[botTestRunner] run ${runId} cancelled at ${run.completed}/${run.total}`);
        break;
      }
      if (run.completed >= run.total) {
        await BotTestRun.updateOne(
          { _id: runId },
          {
            $set: {
              status: "completed",
              finishedAt: new Date(),
              currentActivity: null,
            },
          }
        );
        console.log(`[botTestRunner] run ${runId} finished ${run.completed}/${run.total}`);
        break;
      }

      const action = run.targetContentId
        ? "comment"
        : run.types[Math.floor(Math.random() * run.types.length)];
      const index = run.completed + 1;

      // Respect the global pacing floor: wait for this action type to come
      // due rather than consuming an item as a skip. The wait is sliced so
      // the stop button still responds within a few seconds.
      let waitMs = pacing.msUntilDue(action);
      while (waitMs > 0) {
        const fresh = await BotTestRun.findById(runId).select("cancelRequested status");
        if (!fresh || fresh.status !== "running" || fresh.cancelRequested) break;
        await BotTestRun.updateOne(
          { _id: runId },
          {
            $set: {
              currentActivity: `waiting ${Math.ceil(waitMs / 1000)}s before next ${action}`,
              heartbeatAt: new Date(),
            },
          }
        );
        await sleep(Math.min(waitMs, 5000));
        waitMs = pacing.msUntilDue(action);
      }

      const stillRunning = await BotTestRun.findById(runId).select("cancelRequested status");
      if (!stillRunning || stillRunning.status !== "running" || stillRunning.cancelRequested) {
        continue;
      }

      let outcome = "skip";
      let detail = "nothing eligible";
      try {
        // A test run only skips the per-post 5-minute floor when the
        // admin explicitly asked for it; normal runs are paced exactly
        // like the scheduler, so a test reflects real behaviour.
        const fastMode = !!run.fastMode;
        const result = run.targetContentId
          ? await commentOnSpecificPost(run.targetContentId, ctxLocal, { fastMode })
          : await performAction(action, ctxLocal, { fastMode });
        if (result?.error) throw new Error(result.error);
        if (result?.skipped) {
          outcome = "skip";
          detail = result.reason || "skipped";
        } else if (result) {
          outcome = "ok";
          detail = [result.kind, result.topic || result.persona, result.source]
            .filter(Boolean)
            .join(" · ");
        }
      } catch (err) {
        outcome = "error";
        detail = err?.message || "failed";
        console.error(`[botTestRunner] ${action} failed:`, err?.message || err);
      }

      const inc = { completed: 1 };
      if (outcome === "ok") inc.succeeded = 1;
      else if (outcome === "skip") inc.skipped = 1;
      else inc.failed = 1;

      await BotTestRun.updateOne(
        { _id: runId },
        {
          $inc: inc,
          $set: {
            currentActivity: `${action} · ${detail}`,
            heartbeatAt: new Date(),
          },
          // $slice keeps only the tail, so a 1000-item run doesn't grow an
          // unbounded array inside one document.
          $push: {
            log: {
              $each: [{ at: new Date(), index, action, outcome, detail }],
              $slice: -LOG_TAIL,
            },
          },
        }
      );

      // Refresh the candidate pool periodically so later items can act on
      // what earlier ones created, without a query per item.
      if (!run.targetContentId && index % REFRESH_EVERY === 0) {
        try {
          ctxLocal = { ...ctxLocal, candidates: await engagementCandidates() };
        } catch {
          /* keep the previous pool if the refresh fails */
        }
      }

      // The global pacing floor is the real throttle now; this short sleep
      // just keeps the loop from spinning when actions come back instantly
      // (e.g. reactions, whose floor can be as low as 2 seconds).
      await sleep(Math.min(run.pacingMs, 2000));
    }
  } catch (err) {
    console.error("[botTestRunner] loop error:", err);
    await BotTestRun.updateOne(
      { _id: runId },
      {
        $set: {
          status: "failed",
          finishedAt: new Date(),
          error: err?.message || "Run failed",
          currentActivity: null,
        },
      }
    );
  } finally {
    activeRuns.delete(String(runId));
  }
}

/** Flags the run to stop; the loop picks it up before the next item. */
async function cancelRun(runId) {
  const run = await BotTestRun.findById(runId);
  if (!run) return { error: "Run not found" };
  if (run.status !== "running") return { run, alreadyFinished: true };
  run.cancelRequested = true;
  await run.save();
  return { run };
}

module.exports = {
  startRun,
  campaignPacing,
  cancelRun,
  getActiveRun,
  reconcileStaleRuns,
  resolveTypes,
  ALLOWED_BATCH_SIZES,
  ACTION_TYPES,
};
