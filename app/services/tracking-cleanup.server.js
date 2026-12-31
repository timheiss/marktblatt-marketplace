export const TRACKING_CLEANUP_CONFIG = Object.freeze({
  intervalMs: 15 * 60 * 1000,
  batchSize: 1000,
  maxBatches: 10,
});

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

export function createTrackingCleanupService({
  db,
  now = () => new Date(),
} = {}) {
  if (
    !db ||
    typeof db.marketplaceTrackingEvent?.findMany !== "function" ||
    typeof db.marketplaceTrackingEvent?.deleteMany !== "function"
  ) {
    throw new TypeError("Invalid database client.");
  }

  let running = false;

  async function cleanup({ shop } = {}) {
    if (shop !== ALLOWED_SHOP) {
      return {
        success: false,
        deleted: 0,
        batches: 0,
        reason: "invalid_shop",
      };
    }

    if (running) {
      return {
        success: false,
        deleted: 0,
        batches: 0,
        reason: "already_running",
      };
    }

    running = true;

    let deleted = 0;
    let batches = 0;

    try {
      const cutoff = now();

      if (
        !(cutoff instanceof Date) ||
        !Number.isFinite(cutoff.getTime())
      ) {
        return {
          success: false,
          deleted,
          batches,
          reason: "invalid_date",
        };
      }

      for (
        let index = 0;
        index < TRACKING_CLEANUP_CONFIG.maxBatches;
        index++
      ) {
        const expired =
          await db.marketplaceTrackingEvent.findMany({
            where: {
              expiresAt: {
                lte: cutoff,
              },
            },

            orderBy: [
              { expiresAt: "asc" },
              { eventId: "asc" },
            ],

            take: TRACKING_CLEANUP_CONFIG.batchSize,

            select: {
              eventId: true,
            },
          });

        if (
          !Array.isArray(expired) ||
          expired.length > TRACKING_CLEANUP_CONFIG.batchSize
        ) {
          throw new Error("Invalid cleanup batch.");
        }

        if (expired.length === 0) {
          return {
            success: true,
            deleted,
            batches,
            reason: "completed",
          };
        }

        const eventIds = expired.map(
          (entry) => entry.eventId
        );

        if (
          eventIds.some(
            (id) => typeof id !== "string" || !id
          )
        ) {
          throw new Error("Invalid event ID.");
        }

        const result =
          await db.marketplaceTrackingEvent.deleteMany({
            where: {
              eventId: {
                in: eventIds,
              },

              expiresAt: {
                lte: cutoff,
              },
            },
          });

        if (
          !Number.isInteger(result?.count) ||
          result.count < 0 ||
          result.count > eventIds.length
        ) {
          throw new Error("Invalid deletion count.");
        }

        deleted += result.count;
        batches++;

        if (
          expired.length <
          TRACKING_CLEANUP_CONFIG.batchSize
        ) {
          return {
            success: true,
            deleted,
            batches,
            reason: "completed",
          };
        }
      }

      return {
        success: true,
        deleted,
        batches,
        reason: "batch_limit_reached",
      };
    } catch {
      return {
        success: false,
        deleted,
        batches,
        reason: "cleanup_error",
      };
    } finally {
      running = false;
    }
  }

  return Object.freeze({
    cleanup,
  });
}
