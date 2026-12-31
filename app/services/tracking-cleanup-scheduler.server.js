import {
  createTrackingCleanupService,
  TRACKING_CLEANUP_CONFIG,
} from "./tracking-cleanup.server.js";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

export const TRACKING_SCHEDULER_CONFIG = Object.freeze({
  initialDelayMs: 120_000,
  intervalMs: TRACKING_CLEANUP_CONFIG.intervalMs,
  transactionMaxWaitMs: 2000,
  transactionTimeoutMs: 30_000,
});

export function createTrackingCleanupScheduler({
  db,
  env = process.env,
  schedule = setTimeout,
  cancel = clearTimeout,
  logger = console,
} = {}) {
  if (
    !db ||
    typeof db.$transaction !== "function"
  ) {
    throw new TypeError("Invalid database client.");
  }

  let started = false;
  let timer = null;
  let activeRun = null;

  function enabled() {
    return (
      env.NODE_ENV === "production" &&
      env.MARKTBLATT_TRACKING_CLEANUP_ENABLED === "true" &&
      env.MARKTBLATT_SHOP === ALLOWED_SHOP
    );
  }

  function report(result) {
    try {
      logger.info?.(
        "MARKTBLATT_TRACKING_CLEANUP",
        JSON.stringify(result)
      );
    } catch {
      // Logging must not interrupt scheduling.
    }
  }

  async function runCleanup() {
    if (!enabled()) {
      return {
        success: false,
        deleted: 0,
        batches: 0,
        reason: "disabled",
      };
    }

    try {
      return await db.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw`
            SELECT pg_try_advisory_xact_lock(
              714202626, 1
            ) AS acquired
          `;

          if (rows?.[0]?.acquired !== true) {
            return {
              success: false,
              deleted: 0,
              batches: 0,
              reason: "lock_unavailable",
            };
          }

          if (!enabled()) {
            return {
              success: false,
              deleted: 0,
              batches: 0,
              reason: "disabled",
            };
          }

          const cleanup =
            createTrackingCleanupService({
              db: tx,
            });

          const result = await cleanup.cleanup({
            shop: ALLOWED_SHOP,
          });

          if (!result.success) {
            throw new Error(
              "Tracking cleanup transaction failed."
            );
          }

          return result;
        },
        {
          maxWait:
            TRACKING_SCHEDULER_CONFIG.transactionMaxWaitMs,
          timeout:
            TRACKING_SCHEDULER_CONFIG.transactionTimeoutMs,
        }
      );
    } catch {
      return {
        success: false,
        deleted: 0,
        batches: 0,
        reason: "transaction_error",
      };
    }
  }

  function arm(delay) {
    if (!started || !enabled()) {
      started = false;
      return;
    }

    timer = schedule(() => {
      timer = null;

      if (!started || !enabled()) {
        started = false;
        return;
      }

      activeRun = runCleanup()
        .then(report)
        .finally(() => {
          activeRun = null;

          if (started) {
            arm(
              TRACKING_SCHEDULER_CONFIG.intervalMs
            );
          }
        });

      return activeRun;
    }, delay);

    timer?.unref?.();
  }

  function start() {
    if (!enabled() || started || activeRun) {
      return false;
    }

    started = true;

    arm(
      TRACKING_SCHEDULER_CONFIG.initialDelayMs
    );

    return true;
  }

  async function stop() {
    started = false;

    if (timer !== null) {
      cancel(timer);
      timer = null;
    }

    if (activeRun) {
      await activeRun;
    }
  }

  function status() {
    return {
      enabled: enabled(),
      started,
      running: activeRun !== null,
      scheduled: timer !== null,
    };
  }

  return Object.freeze({
    start,
    stop,
    status,
  });
}
