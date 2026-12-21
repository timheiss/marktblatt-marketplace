export const STRIPE_BACKGROUND_INTERVALS =
  Object.freeze({
    retryMs: 60 * 60 * 1000,
    reconciliationMs: 24 * 60 * 60 * 1000,
    startupDelayMs: 60 * 1000,
  });

export function createStripeBackgroundScheduler({
  runRetry,
  runReconciliation,
  env = process.env,
  now = Date.now,
  schedule = setTimeout,
  cancel = clearTimeout,
  logger = console,
} = {}) {
  if (
    typeof runRetry !== "function" ||
    typeof runReconciliation !== "function" ||
    typeof now !== "function" ||
    typeof schedule !== "function" ||
    typeof cancel !== "function"
  ) {
    throw new Error("INVALID_BACKGROUND_CONFIGURATION");
  }

  let started = false;
  let running = false;
  let timer = null;
  let activeRun = null;

  let nextRetryAt = null;
  let nextReconciliationAt = null;

  let retryRuns = 0;
  let reconciliationRuns = 0;
  let failedRuns = 0;

  const enabled = () =>
    env.STRIPE_BACKGROUND_JOBS_ENABLED === "true" &&
    env.STRIPE_WEBHOOK_ENABLED === "true" &&
    env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED === "true";

  function log(level, message) {
    try {
      if (typeof logger?.[level] === "function") {
        logger[level](message);
      }
    } catch {
      // Logging must not interrupt processing.
    }
  }

  function readTime() {
    const value = now();

    if (
      !Number.isSafeInteger(value) ||
      value <= 0 ||
      !Number.isFinite(new Date(value).getTime())
    ) {
      throw new Error("INVALID_BACKGROUND_TIME");
    }

    return value;
  }

  function getStatus() {
    return {
      started,
      running,
      enabled: enabled(),
      nextRetryAt,
      nextReconciliationAt,
      retryRuns,
      reconciliationRuns,
      failedRuns,
    };
  }

  function clearTimer() {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  }

  function armTimer() {
    clearTimer();

    if (!started || running) {
      return;
    }

    const currentTime = readTime();

    const nextTime = enabled()
      ? Math.min(
          nextRetryAt,
          nextReconciliationAt
        )
      : currentTime +
        STRIPE_BACKGROUND_INTERVALS.retryMs;

    const delay = Math.max(
      1000,
      nextTime - currentTime
    );

    timer = schedule(() => {
      timer = null;

      void tick().catch(() => {
        log(
          "error",
          "STRIPE_BACKGROUND: SCHEDULER_FAILED"
        );

        started = false;
        clearTimer();
      });
    }, delay);

    if (typeof timer?.unref === "function") {
      timer.unref();
    }
  }

  async function execute(name, operation) {
    try {
      const result = await operation();

      if (result?.success !== true) {
        failedRuns++;

        log(
          "warn",
          "STRIPE_BACKGROUND: " + name +
          "_NOT_COMPLETED"
        );

        return false;
      }

      log(
        "info",
        "STRIPE_BACKGROUND: " + name +
        "_COMPLETED"
      );

      return true;

    } catch {
      failedRuns++;

      log(
        "error",
        "STRIPE_BACKGROUND: " + name +
        "_FAILED"
      );

      return false;
    }
  }

  async function tick() {
    if (!started || running) {
      return {
        success: false,
        reason: "BACKGROUND_NOT_AVAILABLE",
      };
    }

    clearTimer();

    if (!enabled()) {
      armTimer();

      return {
        success: false,
        reason: "BACKGROUND_DISABLED",
      };
    }

    running = true;

    const operation = async () => {
      let success = true;

      if (
        started &&
        enabled() &&
        readTime() >= nextRetryAt
      ) {
        retryRuns++;

        const result = await execute(
          "RETRY",
          runRetry
        );

        nextRetryAt =
          readTime() +
          STRIPE_BACKGROUND_INTERVALS.retryMs;

        success = success && result;
      }

      if (
        started &&
        enabled() &&
        readTime() >= nextReconciliationAt
      ) {
        reconciliationRuns++;

        const result = await execute(
          "RECONCILIATION",
          runReconciliation
        );

        nextReconciliationAt =
          readTime() +
          STRIPE_BACKGROUND_INTERVALS.reconciliationMs;

        success = success && result;
      }

      return {
        success,
        ...getStatus(),
      };
    };

    activeRun = Promise.resolve().then(operation);

    try {
      return await activeRun;
    } finally {
      running = false;
      activeRun = null;

      if (started) {
        armTimer();
      }
    }
  }

  function start() {
    if (started || running) {
      return {
        success: false,
        reason: "BACKGROUND_ALREADY_STARTED",
      };
    }

    if (!enabled()) {
      return {
        success: false,
        reason: "BACKGROUND_DISABLED",
      };
    }

    const firstRunAt =
      readTime() +
      STRIPE_BACKGROUND_INTERVALS.startupDelayMs;

    nextRetryAt = firstRunAt;
    nextReconciliationAt = firstRunAt;

    started = true;

    try {
      armTimer();
    } catch (error) {
      started = false;
      clearTimer();

      throw error;
    }

    log(
      "info",
      "STRIPE_BACKGROUND: STARTED"
    );

    return {
      success: true,
      ...getStatus(),
    };
  }

  async function stop() {
    started = false;

    clearTimer();

    if (activeRun) {
      await activeRun;
    }

    log(
      "info",
      "STRIPE_BACKGROUND: STOPPED"
    );

    return {
      success: true,
      ...getStatus(),
    };
  }

  return Object.freeze({
    start,
    stop,
    tick,
    getStatus,
  });
}
