import {
  runStripeDailySync,
} from "./stripe-daily-sync.server.js";

const SHOP = "0yr6cb-b4.myshopify.com";

export const DAILY_SYNC_INTERVAL_MS =
  24 * 60 * 60 * 1000;

const STARTUP_DELAY_MS = 60 * 1000;

export function startStripeDailyScheduler({
  db,
  loadAdmin,
  env = process.env,
  runSync = runStripeDailySync,
} = {}) {
  const enabled = () =>
    env.STRIPE_DAILY_SYNC_ENABLED === "true" &&
    env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED === "true" &&
    env.STRIPE_WEBHOOK_ENABLED !== "true" &&
    env.STRIPE_BACKGROUND_JOBS_ENABLED !== "true";

  if (!enabled()) {
    return {
      started: false,
      reason: "DAILY_SYNC_DISABLED",
      async stop() {},
    };
  }

  if (
    !db ||
    typeof db.$transaction !== "function" ||
    typeof loadAdmin !== "function"
  ) {
    throw new Error("INVALID_DAILY_SCHEDULER_CONFIGURATION");
  }

  let stopped = false;
  let timer = null;
  let activeRun = null;

  function schedule(delay) {
    if (stopped) return;

    timer = setTimeout(() => {
      timer = null;

      activeRun = execute().finally(() => {
        activeRun = null;

        if (!stopped) {
          schedule(DAILY_SYNC_INTERVAL_MS);
        }
      });
    }, delay);

    timer.unref?.();
  }

  async function execute() {
    if (stopped || !enabled()) {
      return;
    }

    try {
      const result = await runSync({
        db,
        env,
        dryRun: false,

        async loadAdmin(shop) {
          if (shop !== SHOP) {
            throw new Error("INVALID_MARKTBLATT_SHOP");
          }

          return loadAdmin(shop);
        },
      });

      console.info(
        "STRIPE_DAILY_SYNC:",
        JSON.stringify({
          success: result.success === true,
          customerCount: result.customerCount ?? 0,
          added: result.added ?? 0,
          removed: result.removed ?? 0,
          unchanged: result.unchanged ?? 0,
          skipped: result.skipped ?? 0,
          failed: result.failed ?? 0,
          reason: result.reason ?? null,
          completedAt: result.completedAt ?? null,
        })
      );

    } catch {
      console.error("STRIPE_DAILY_SYNC: FAILED");
    }
  }

  schedule(STARTUP_DELAY_MS);

  console.info("STRIPE_DAILY_SYNC: SCHEDULER_STARTED");

  return {
    started: true,

    async stop() {
      stopped = true;

      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }

      if (activeRun) {
        await activeRun;
      }
    },
  };
}
