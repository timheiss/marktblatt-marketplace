export const STRIPE_RECOVERY_MIN_AGE_MS =
  15 * 60 * 1000;

export const STRIPE_RECOVERY_MAX_RESULTS = 100;

export async function findInterruptedStripeEvents(
  db,
  {
    now = Date.now(),
    minimumAgeMs = STRIPE_RECOVERY_MIN_AGE_MS,
    limit = STRIPE_RECOVERY_MAX_RESULTS,
  } = {}
) {
  if (
    !db ||
    typeof db.stripeWebhookEvent?.findMany !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  if (
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    !Number.isFinite(new Date(now).getTime())
  ) {
    throw new Error("INVALID_RECOVERY_TIME");
  }

  if (
    !Number.isSafeInteger(minimumAgeMs) ||
    minimumAgeMs < STRIPE_RECOVERY_MIN_AGE_MS ||
    minimumAgeMs >= now
  ) {
    throw new Error("INVALID_RECOVERY_AGE");
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > STRIPE_RECOVERY_MAX_RESULTS
  ) {
    throw new Error("INVALID_RECOVERY_LIMIT");
  }

  const cutoff =
    new Date(now - minimumAgeMs);

  const records =
    await db.stripeWebhookEvent.findMany({
      where: {
        status: "processing",

        OR: [
          {
            processingStartedAt: {
              lte: cutoff,
            },
          },
          {
            processingStartedAt: null,
          },
          {
            processingToken: null,
          },
        ],
      },

      orderBy: [
        {
          processingStartedAt: "asc",
        },
        {
          eventId: "asc",
        },
      ],

      take: limit + 1,

      select: {
        eventId: true,
        eventType: true,
        stripeSubscriptionId: true,
        customerId: true,
        status: true,
        attempts: true,
        processingStartedAt: true,
        receivedAt: true,
        updatedAt: true,
      },
    });

  if (
    !Array.isArray(records) ||
    records.length > limit + 1
  ) {
    throw new Error("INVALID_RECOVERY_RESULT");
  }

  return {
    success: true,
    readOnly: true,
    cutoff: cutoff.toISOString(),
    count: Math.min(records.length, limit),
    hasMore: records.length > limit,
    events: records.slice(0, limit),
  };
}

export async function findRetryableStripeEvents(
  db,
  {
    limit = STRIPE_RECOVERY_MAX_RESULTS,
    maxAttempts = 10,
    now = Date.now(),
    retryDelayMs = 5 * 60 * 1000,
  } = {}
) {
  if (
    !db ||
    typeof db.stripeWebhookEvent?.findMany !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > STRIPE_RECOVERY_MAX_RESULTS
  ) {
    throw new Error("INVALID_RECOVERY_LIMIT");
  }

  if (
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 10
  ) {
    throw new Error("INVALID_ATTEMPT_LIMIT");
  }

  if (
    !Number.isSafeInteger(now) ||
    !Number.isFinite(new Date(now).getTime()) ||
    !Number.isSafeInteger(retryDelayMs) ||
    retryDelayMs < 300000 ||
    retryDelayMs >= now
  ) {
    throw new Error("INVALID_RETRY_TIME");
  }

  const retryBefore =
    new Date(now - retryDelayMs);

  const records =
    await db.stripeWebhookEvent.findMany({
      where: {
        customerId: null,
        processingToken: null,

        attempts: {
          lt: maxAttempts,
        },

        OR: [
          {
            status: "received",
          },
          {
            status: "failed",
            updatedAt: {
              lte: retryBefore,
            },
          },
        ],
      },

      orderBy: [
        {
          receivedAt: "asc",
        },
        {
          eventId: "asc",
        },
      ],

      take: limit + 1,

      select: {
        eventId: true,
        eventType: true,
        stripeSubscriptionId: true,
        customerId: true,
        status: true,
        attempts: true,
        receivedAt: true,
        updatedAt: true,
        lastError: true,
      },
    });

  if (
    !Array.isArray(records) ||
    records.length > limit + 1
  ) {
    throw new Error("INVALID_RECOVERY_RESULT");
  }

  if (
    typeof db.stripeCustomerSyncLock?.findMany !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  const candidates = records.slice(0, limit);

  const locks = candidates.length === 0
    ? []
    : await db.stripeCustomerSyncLock.findMany({
        where: {
          eventId: {
            in: candidates.map(
              (record) => record.eventId
            ),
          },
        },
        select: {
          eventId: true,
        },
      });

  if (!Array.isArray(locks)) {
    throw new Error("INVALID_LOCK_RESULT");
  }

  const lockedEventIds = new Set(
    locks.map((lock) => lock.eventId)
  );

  const eligible = [];
  const blocked = [];

  for (const record of candidates) {
    let reason = null;

    if (record.customerId !== null) {
      reason = "CUSTOMER_ALREADY_BOUND";
    } else if (lockedEventIds.has(record.eventId)) {
      reason = "DURABLE_LOCK_PRESENT";
    } else if (
      typeof record.stripeSubscriptionId !== "string" ||
      !/^sub_[A-Za-z0-9]+$/.test(
        record.stripeSubscriptionId
      )
    ) {
      reason = "SUBSCRIPTION_UNRESOLVED";
    }

    if (reason) {
      blocked.push({
        eventId: record.eventId,
        reason,
      });
    } else {
      eligible.push(record);
    }
  }

  return {
    success: true,
    readOnly: true,
    count: eligible.length,
    scannedCount: candidates.length,
    blockedCount: blocked.length,
    hasMore: records.length > limit,
    events: eligible,
    blocked,
  };
}
