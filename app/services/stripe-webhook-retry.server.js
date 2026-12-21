import {
  findRetryableStripeEvents,
} from "./stripe-webhook-recovery.server.js";

import {
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  failStripeWebhookEvent,
} from "./stripe-webhook-events.server.js";

import {
  processLockedStripeWebhookEvent,
} from "./stripe-webhook-processing.server.js";

export async function retryStoredStripeEvents(
  {
    db,
    loadAdmin,
    limit = 20,
  },
  {
    findEvents = findRetryableStripeEvents,
    claimEvent = claimStripeWebhookEvent,
    completeEvent = completeStripeWebhookEvent,
    failEvent = failStripeWebhookEvent,
    processEvent = processLockedStripeWebhookEvent,
    env = process.env,
  } = {}
) {
  const enabled = () =>
    env.STRIPE_WEBHOOK_ENABLED === "true" &&
    env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED === "true";

  if (!enabled()) {
    return {
      success: false,
      reason: "RETRY_PROCESSING_DISABLED",
      processed: 0,
    };
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 20
  ) {
    throw new Error("INVALID_RETRY_LIMIT");
  }

  if (
    !db ||
    typeof db.stripeWebhookEvent?.findUnique !== "function" ||
    typeof db.stripeCustomerSyncLock?.findUnique !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  if (typeof loadAdmin !== "function") {
    throw new Error("ADMIN_API_FAILED");
  }

  const selection = await findEvents(db, { limit });

  if (
    selection?.success !== true ||
    selection.readOnly !== true ||
    !Array.isArray(selection.events) ||
    selection.events.length > limit
  ) {
    throw new Error("INVALID_RETRY_SELECTION");
  }

  const results = [];
  const seen = new Set();

  for (const candidate of selection.events) {
    if (!enabled()) {
      break;
    }

    if (
      typeof candidate?.eventId !== "string" ||
      !/^evt_[A-Za-z0-9]+$/.test(candidate.eventId) ||
      seen.has(candidate.eventId)
    ) {
      throw new Error("INVALID_RETRY_CANDIDATE");
    }

    const eventId = candidate.eventId;
    seen.add(eventId);

    try {
      const current =
        await db.stripeWebhookEvent.findUnique({
          where: { eventId },
        });

      if (
        !current ||
        current.eventId !== eventId ||
        current.customerId !== null ||
        current.processingToken !== null ||
        !["received", "failed"].includes(current.status) ||
        typeof current.stripeSubscriptionId !== "string" ||
        !/^sub_[A-Za-z0-9]+$/.test(
          current.stripeSubscriptionId
        ) ||
        current.stripeSubscriptionId !==
          candidate.stripeSubscriptionId
      ) {
        results.push({
          eventId,
          status: "skipped",
        });

        continue;
      }

      if (!enabled()) {
        break;
      }

      const processingToken =
        await claimEvent(db, eventId);

      if (!processingToken) {
        results.push({
          eventId,
          status: "skipped",
        });

        continue;
      }

      const claimed = {
        ...current,
        status: "processing",
        processingToken,
      };

      let result;

      try {
        result = await processEvent({
          db,
          record: claimed,
          loadAdmin,
        });
      } catch {
        /*
         * The general failure handler must reject
         * bound events and remaining durable locks.
         */
        try {
          await failEvent(db, {
            eventId,
            processingToken,
            errorCode: "PROCESSING_FAILED",
          });
        } catch {
          // Uncertain state: no further mutation.
        }

        results.push({
          eventId,
          status: "unconfirmed",
        });

        continue;
      }

      if (
        result?.success === true &&
        result.ignored === true &&
        result.lockAcquired === false
      ) {
        await completeEvent(db, {
          eventId,
          processingToken,
        });
      } else if (
        result?.success === true &&
        result.completed === true &&
        result.released === true
      ) {
        // Already completed by the locked processor.
      } else {
        if (
          (
            result?.reason === "CUSTOMER_SYNC_LOCK_BUSY" &&
            result.lockAcquired === false
          ) ||
          result?.reason === "CUSTOMER_TAG_WRITES_DISABLED"
        ) {
          await failEvent(db, {
            eventId,
            processingToken,
            errorCode: "PROCESSING_FAILED",
          });
        }

        results.push({
          eventId,
          status: "not_completed",
        });

        continue;
      }

      const confirmed =
        await db.stripeWebhookEvent.findUnique({
          where: { eventId },
          select: {
            eventId: true,
            status: true,
            processingToken: true,
            stripeSubscriptionId: true,
            processedAt: true,
          },
        });

      const remainingLock =
        await db.stripeCustomerSyncLock.findUnique({
          where: { eventId },
          select: { eventId: true },
        });

      const completed =
        confirmed?.eventId === eventId &&
        confirmed.status === "processed" &&
        confirmed.processingToken === null &&
        confirmed.stripeSubscriptionId ===
          current.stripeSubscriptionId &&
        confirmed.processedAt instanceof Date &&
        Number.isFinite(confirmed.processedAt.getTime()) &&
        remainingLock === null;

      results.push({
        eventId,
        status: completed
          ? "processed"
          : "unconfirmed",
      });

    } catch {
      /*
       * Never perform a second mutation after an
       * uncertain transaction or completion.
       */
      results.push({
        eventId,
        status: "unconfirmed",
      });
    }
  }

  const count = (status) =>
    results.filter(
      (result) => result.status === status
    ).length;

  return {
    success:
      count("unconfirmed") === 0 &&
      count("not_completed") === 0 &&
      enabled(),

    selected: selection.events.length,
    processed: count("processed"),
    skipped: count("skipped"),
    notCompleted: count("not_completed"),
    unconfirmed: count("unconfirmed"),

    blocked: selection.blockedCount ?? 0,
    hasMore: selection.hasMore === true,
    stopped: !enabled(),

    results,
  };
}
