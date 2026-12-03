const BotTestRun = require("../../models/kokohor/BotTestRun");
const {
  buildActionContext,
  performAction,
  engagementCandidates,
  ACTION_TYPES,
} = require("./botEngine");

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
async function startRun({ total, types, pacingMs, startedBy }) {
  await reconcileStaleRuns();

  const existing = await BotTestRun.findOne({ status: "running" });
  if (existing) {
    return { error: "A test run is already in progress.", run: existing };
  }

  const ctxProbe = await buildActionContext();
  if (ctxProbe.error) return { error: ctxProbe.error };

  const run = await BotTestRun.create({
    total,
    types: resolveTypes(types),
    pacingMs: Math.min(Math.max(Number(pacingMs) || 400, MIN_PACING_MS), MAX_PACING_MS),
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
        "total completed succeeded skipped failed types pacingMs cancelRequested status"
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

      const action = run.types[Math.floor(Math.random() * run.types.length)];
      const index = run.completed + 1;

      let outcome = "skip";
      let detail = "nothing eligible";
      try {
        const result = await performAction(action, ctxLocal);
        if (result) {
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
      if (index % REFRESH_EVERY === 0) {
        try {
          ctxLocal = { ...ctxLocal, candidates: await engagementCandidates() };
        } catch {
          /* keep the previous pool if the refresh fails */
        }
      }

      // The pacing that makes items drop one by one rather than at once.
      await sleep(run.pacingMs);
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
  cancelRun,
  getActiveRun,
  reconcileStaleRuns,
  resolveTypes,
  ALLOWED_BATCH_SIZES,
  ACTION_TYPES,
};
