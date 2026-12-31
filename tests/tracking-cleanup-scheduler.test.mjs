import test from "node:test";
import assert from "node:assert/strict";

import {
  createTrackingCleanupScheduler,
  TRACKING_SCHEDULER_CONFIG,
} from "../app/services/tracking-cleanup-scheduler.server.js";

const shop = "0yr6cb-b4.myshopify.com";

function setup({
  eventCount = 0,
} = {}) {
  const env = {
    NODE_ENV: "production",
    MARKTBLATT_SHOP: shop,
    MARKTBLATT_TRACKING_CLEANUP_ENABLED: "true",
    MARKTBLATT_TRACKING_ENABLED: "false",
  };

  const timers = new Map();
  const logs = [];
  const queries = [];

  let events = Array.from(
    { length: eventCount },
    (_, index) => ({
      eventId: `event-${index}`,
      expiresAt: new Date("2000-01-01T00:00:00Z"),
    })
  );

  let timerId = 0;
  let transactions = 0;
  let lockCalls = 0;
  let cleanupCalls = 0;
  let deleteCalls = 0;
  let commits = 0;
  let rollbacks = 0;
  let unrefCalls = 0;

  let lockAvailable = true;
  let failTransaction = false;
  let failCleanup = false;
  let failCommit = false;
  let failDeleteAfter = Infinity;
  let failLogging = false;

  let beforeCleanup = null;
  let afterLock = null;

  const db = {
    async $transaction(fn, options) {
      transactions++;

      assert.equal(options.maxWait, 2000);
      assert.equal(options.timeout, 30000);

      if (failTransaction) {
        throw new Error("Transaction failed");
      }

      let nextEvents = structuredClone(events);

      const tx = {
        async $queryRaw(strings) {
          lockCalls++;

          const sql = strings.join("");

          queries.push(sql);

          assert.match(
            sql,
            /pg_try_advisory_xact_lock/
          );

          assert.match(
            sql,
            /714202626,\s*1/
          );

          assert.doesNotMatch(
            sql,
            /714202626::bigint/
          );

          if (afterLock) {
            await afterLock();
          }

          return [{
            acquired: lockAvailable,
          }];
        },

        marketplaceTrackingEvent: {
          async findMany({ where, take }) {
            cleanupCalls++;

            if (beforeCleanup) {
              await beforeCleanup();
            }

            if (failCleanup) {
              throw new Error("Cleanup failed");
            }

            return nextEvents
              .filter(
                (row) =>
                  row.expiresAt <= where.expiresAt.lte
              )
              .slice(0, take)
              .map(({ eventId }) => ({ eventId }));
          },

          async deleteMany({ where }) {
            deleteCalls++;

            if (deleteCalls > failDeleteAfter) {
              throw new Error("Deletion failed");
            }

            const ids = new Set(where.eventId.in);
            const previous = nextEvents.length;

            nextEvents = nextEvents.filter(
              (row) =>
                !ids.has(row.eventId) ||
                row.expiresAt > where.expiresAt.lte
            );

            return {
              count: previous - nextEvents.length,
            };
          },
        },

        get marketplaceProductStatistics() {
          throw new Error(
            "Statistics must not be accessed"
          );
        },
      };

      try {
        const result = await fn(tx);

        if (failCommit) {
          throw new Error("Commit failed");
        }

        events = nextEvents;
        commits++;

        return result;
      } catch (error) {
        rollbacks++;
        throw error;
      }
    },
  };

  const scheduler = createTrackingCleanupScheduler({
    db,
    env,

    schedule(fn, delay) {
      const handle = {
        id: ++timerId,

        unref() {
          unrefCalls++;
        },
      };

      timers.set(handle, { fn, delay });

      return handle;
    },

    cancel(handle) {
      timers.delete(handle);
    },

    logger: {
      info(label, value) {
        if (failLogging) {
          throw new Error("Logging failed");
        }

        logs.push({
          label,
          result: JSON.parse(value),
        });
      },
    },
  });

  async function fire() {
    const next = timers.entries().next().value;

    assert.ok(next, "No scheduled timer");

    const [handle, timer] = next;

    timers.delete(handle);

    return timer.fn();
  }

  return {
    scheduler,
    env,
    logs,
    queries,
    fire,

    events: () => events,
    timerCount: () => timers.size,

    delays: () =>
      [...timers.values()].map(
        (timer) => timer.delay
      ),

    transactions: () => transactions,
    lockCalls: () => lockCalls,
    cleanupCalls: () => cleanupCalls,
    deleteCalls: () => deleteCalls,
    commits: () => commits,
    rollbacks: () => rollbacks,
    unrefCalls: () => unrefCalls,

    setLockAvailable(value) {
      lockAvailable = value;
    },

    setTransactionFailure(value) {
      failTransaction = value;
    },

    setCleanupFailure(value) {
      failCleanup = value;
    },

    setCommitFailure(value) {
      failCommit = value;
    },

    setFailDeleteAfter(value) {
      failDeleteAfter = value;
    },

    setLoggingFailure(value) {
      failLogging = value;
    },

    setBeforeCleanup(fn) {
      beforeCleanup = fn;
    },

    setAfterLock(fn) {
      afterLock = fn;
    },
  };
}

// =======================================================
// CONFIGURATION AND ACTIVATION
// =======================================================

test("Scheduler configuration correct", () => {
  assert.deepEqual(
    TRACKING_SCHEDULER_CONFIG,
    {
      initialDelayMs: 120000,
      intervalMs: 900000,
      transactionMaxWaitMs: 2000,
      transactionTimeoutMs: 30000,
    }
  );
});

test("Invalid database client rejected", () => {
  for (const db of [null, {}, { $transaction: null }]) {
    assert.throws(
      () => createTrackingCleanupScheduler({ db }),
      TypeError
    );
  }
});

test("No automatic start", () => {
  const t = setup();

  assert.equal(t.timerCount(), 0);
  assert.equal(t.transactions(), 0);

  assert.deepEqual(
    t.scheduler.status(),
    {
      enabled: true,
      started: false,
      running: false,
      scheduled: false,
    }
  );
});

test("Disabled by default", () => {
  const t = setup();

  delete t.env.MARKTBLATT_TRACKING_CLEANUP_ENABLED;

  assert.equal(t.scheduler.start(), false);
  assert.equal(t.timerCount(), 0);
});

test("Only exact true flag enables scheduler", () => {
  for (const value of [
    "false", "TRUE", "1", "", undefined,
  ]) {
    const t = setup();

    t.env.MARKTBLATT_TRACKING_CLEANUP_ENABLED =
      value;

    assert.equal(t.scheduler.start(), false);
  }
});

test("Development environment rejected", () => {
  const t = setup();

  t.env.NODE_ENV = "development";

  assert.equal(t.scheduler.start(), false);
});

test("Foreign shop rejected", () => {
  const t = setup();

  t.env.MARKTBLATT_SHOP =
    "foreign.myshopify.com";

  assert.equal(t.scheduler.start(), false);
});

test("Missing shop rejected", () => {
  const t = setup();

  delete t.env.MARKTBLATT_SHOP;

  assert.equal(t.scheduler.start(), false);
});

// =======================================================
// TIMER MANAGEMENT
// =======================================================

test("Initial delay is 120 seconds", async () => {
  const t = setup();

  assert.equal(t.scheduler.start(), true);
  assert.deepEqual(t.delays(), [120000]);
  assert.equal(t.transactions(), 0);

  await t.scheduler.stop();
});

test("Timer does not keep Node process alive", async () => {
  const t = setup();

  t.scheduler.start();

  assert.equal(t.unrefCalls(), 1);

  await t.scheduler.stop();
});

test("Duplicate start prevented", async () => {
  const t = setup();

  assert.equal(t.scheduler.start(), true);
  assert.equal(t.scheduler.start(), false);
  assert.equal(t.timerCount(), 1);

  await t.scheduler.stop();
});

test("Cleanup independent of event collection", async () => {
  const t = setup();

  assert.equal(
    t.env.MARKTBLATT_TRACKING_ENABLED,
    "false"
  );

  t.scheduler.start();
  await t.fire();

  assert.equal(t.cleanupCalls(), 1);

  await t.scheduler.stop();
});

test("Next run scheduled after completion", async () => {
  const t = setup();

  t.scheduler.start();
  await t.fire();

  assert.deepEqual(t.delays(), [900000]);

  await t.scheduler.stop();
});

test("Disabled before execution prevents database access", async () => {
  const t = setup();

  t.scheduler.start();

  t.env.MARKTBLATT_TRACKING_CLEANUP_ENABLED =
    "false";

  await t.fire();

  assert.equal(t.transactions(), 0);
  assert.equal(t.timerCount(), 0);
  assert.equal(t.scheduler.status().started, false);
});

test("Stop cancels pending timer", async () => {
  const t = setup();

  t.scheduler.start();
  await t.scheduler.stop();

  assert.equal(t.timerCount(), 0);
  assert.equal(t.scheduler.status().started, false);
});

test("Scheduler can restart after stop", async () => {
  const t = setup();

  t.scheduler.start();
  await t.scheduler.stop();

  assert.equal(t.scheduler.start(), true);
  assert.deepEqual(t.delays(), [120000]);

  await t.scheduler.stop();
});

// =======================================================
// DATABASE LOCK AND TRANSACTIONS
// =======================================================

test("Separate advisory lock namespace used", async () => {
  const t = setup();

  t.scheduler.start();
  await t.fire();

  assert.equal(t.lockCalls(), 1);
  assert.equal(t.cleanupCalls(), 1);

  assert.match(
    t.queries[0],
    /714202626,\s*1/
  );

  await t.scheduler.stop();
});

test("Unavailable lock skips cleanup", async () => {
  const t = setup();

  t.setLockAvailable(false);
  t.scheduler.start();

  await t.fire();

  assert.equal(t.cleanupCalls(), 0);
  assert.equal(t.deleteCalls(), 0);

  assert.equal(
    t.logs[0].result.reason,
    "lock_unavailable"
  );

  assert.equal(t.timerCount(), 1);

  await t.scheduler.stop();
});

test("Activation checked again after lock acquisition", async () => {
  const t = setup();

  t.setAfterLock(() => {
    t.env.MARKTBLATT_TRACKING_CLEANUP_ENABLED =
      "false";
  });

  t.scheduler.start();
  await t.fire();

  assert.equal(t.lockCalls(), 1);
  assert.equal(t.cleanupCalls(), 0);
  assert.equal(t.deleteCalls(), 0);

  assert.equal(
    t.logs[0].result.reason,
    "disabled"
  );

  assert.equal(t.timerCount(), 0);

  await t.scheduler.stop();
});

test("Successful cleanup committed", async () => {
  const t = setup({ eventCount: 3 });

  t.scheduler.start();
  await t.fire();

  assert.equal(t.events().length, 0);
  assert.equal(t.commits(), 1);
  assert.equal(t.rollbacks(), 0);

  assert.equal(
    t.logs[0].result.deleted,
    3
  );

  await t.scheduler.stop();
});

test("Transaction failure handled", async () => {
  const t = setup();

  t.setTransactionFailure(true);
  t.scheduler.start();

  await t.fire();

  assert.equal(
    t.logs[0].result.reason,
    "transaction_error"
  );

  assert.equal(t.timerCount(), 1);

  await t.scheduler.stop();
});

test("Cleanup failure aborts transaction", async () => {
  const t = setup({ eventCount: 3 });

  t.setCleanupFailure(true);
  t.scheduler.start();

  await t.fire();

  assert.equal(t.commits(), 0);
  assert.equal(t.rollbacks(), 1);
  assert.equal(t.events().length, 3);

  assert.equal(
    t.logs[0].result.reason,
    "transaction_error"
  );

  await t.scheduler.stop();
});

test("Partial deletion rolled back by scheduler", async () => {
  const t = setup({ eventCount: 1500 });

  t.setFailDeleteAfter(1);
  t.scheduler.start();

  await t.fire();

  assert.equal(t.deleteCalls(), 2);
  assert.equal(t.events().length, 1500);
  assert.equal(t.commits(), 0);
  assert.equal(t.rollbacks(), 1);

  assert.equal(
    t.logs[0].result.deleted,
    0
  );

  await t.scheduler.stop();
});

test("Commit failure leaves original events intact", async () => {
  const t = setup({ eventCount: 3 });

  t.setCommitFailure(true);
  t.scheduler.start();

  await t.fire();

  assert.equal(t.events().length, 3);
  assert.equal(t.commits(), 0);
  assert.equal(t.rollbacks(), 1);

  assert.equal(
    t.logs[0].result.reason,
    "transaction_error"
  );

  await t.scheduler.stop();
});

test("Scheduler recovers after failure", async () => {
  const t = setup({ eventCount: 3 });

  t.setTransactionFailure(true);
  t.scheduler.start();

  await t.fire();

  t.setTransactionFailure(false);

  await t.fire();

  assert.equal(t.logs[1].result.success, true);
  assert.equal(t.events().length, 0);

  await t.scheduler.stop();
});

test("Logging failure does not interrupt scheduling", async () => {
  const t = setup();

  t.setLoggingFailure(true);
  t.scheduler.start();

  await t.fire();

  assert.equal(t.commits(), 1);
  assert.equal(t.timerCount(), 1);
  assert.deepEqual(t.delays(), [900000]);

  await t.scheduler.stop();
});

// =======================================================
// CONCURRENT EXECUTION AND SHUTDOWN
// =======================================================

test("No overlapping cleanup runs", {
  timeout: 5000,
}, async () => {
  const t = setup();

  let release;

  const gate = new Promise((resolve) => {
    release = resolve;
  });

  t.setBeforeCleanup(() => gate);
  t.scheduler.start();

  const run = t.fire();

  try {
    assert.equal(t.scheduler.status().running, true);
    assert.equal(t.timerCount(), 0);
    assert.equal(t.scheduler.start(), false);
  } finally {
    release();
    await run;
    await t.scheduler.stop();
  }
});

test("Stop waits for active cleanup", {
  timeout: 5000,
}, async () => {
  const t = setup();

  let release;

  const gate = new Promise((resolve) => {
    release = resolve;
  });

  t.setBeforeCleanup(() => gate);
  t.scheduler.start();

  const run = t.fire();

  let stopped = false;

  const stopping = t.scheduler.stop().then(() => {
    stopped = true;
  });

  try {
    assert.equal(stopped, false);
    assert.equal(t.scheduler.start(), false);
  } finally {
    release();
    await run;
    await stopping;
  }

  assert.equal(stopped, true);
  assert.equal(t.timerCount(), 0);
  assert.equal(t.scheduler.status().running, false);
});
