import { randomUUID } from "node:crypto";

export const STRIPE_EVENT_TYPES = Object.freeze([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
]);

const ERROR_CODES = Object.freeze([
  "STRIPE_API_FAILED",
  "CUSTOMER_UNRESOLVED",
  "SUBSCRIPTION_UNRESOLVED",
  "ADMIN_API_FAILED",
  "SYNC_INCOMPLETE",
  "PROCESSING_FAILED",
]);

export async function registerStripeWebhookEvent(
  db,
  event,
  subscriptionId = null
) {
  if (
    event?.livemode !== true ||
    typeof event.id !== "string" ||
    !/^evt_[A-Za-z0-9]+$/.test(event.id) ||
    !STRIPE_EVENT_TYPES.includes(event.type) ||
    !Number.isSafeInteger(event.created) ||
    event.created <= 0 ||
    !Number.isFinite(
      new Date(event.created * 1000).getTime()
    )
  ) {
    throw new Error("INVALID_STRIPE_EVENT");
  }

  if (
    subscriptionId !== null &&
    (
      typeof subscriptionId !== "string" ||
      !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)
    )
  ) {
    throw new Error("INVALID_SUBSCRIPTION_ID");
  }

  const record =
    await db.stripeWebhookEvent.upsert({
      where: {
        eventId: event.id,
      },

      create: {
        eventId: event.id,
        eventType: event.type,
        stripeSubscriptionId: subscriptionId,
        stripeCreatedAt:
          new Date(event.created * 1000),
        status: "received",
      },

      update: {},
    });

  if (
    record.eventType !== event.type ||
    record.stripeSubscriptionId !== subscriptionId ||
    record.stripeCreatedAt.getTime() !==
      event.created * 1000
  ) {
    throw new Error("STRIPE_EVENT_CONFLICT");
  }

  return record;
}

async function updateUnboundStripeEvent(
  db,
  eventId,
  query
) {
  if (
    !db ||
    typeof db.$transaction !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  return db.$transaction(
    async (tx) => {
      const lock =
        await tx.stripeCustomerSyncLock.findUnique({
          where: { eventId },
          select: { eventId: true },
        });

      if (lock !== null) {
        return { count: 0 };
      }

      return tx.stripeWebhookEvent.updateMany(query);
    },
    {
      isolationLevel: "Serializable",
    }
  );
}

export async function claimStripeWebhookEvent(
  db,
  eventId,
  {
    now = Date.now(),
  } = {}
) {
  if (
    !db ||
    typeof db.stripeWebhookEvent?.updateMany !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  if (
    typeof eventId !== "string" ||
    !/^evt_[A-Za-z0-9]+$/.test(eventId)
  ) {
    throw new Error("INVALID_STRIPE_EVENT");
  }

  const retryDelayMs = 5 * 60 * 1000;
  const maxAttempts = 10;

  if (
    !Number.isSafeInteger(now) ||
    now <= retryDelayMs ||
    !Number.isFinite(new Date(now).getTime())
  ) {
    throw new Error("INVALID_RETRY_TIME");
  }

  const processingToken = randomUUID();

  const retryBefore =
    new Date(now - retryDelayMs);

  const result =
    await updateUnboundStripeEvent(db, eventId, {
      where: {
        eventId,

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

      data: {
        status: "processing",
        processingToken,
        processingStartedAt: new Date(now),
        processedAt: null,
        lastError: null,

        attempts: {
          increment: 1,
        },
      },
    });

  if (result.count !== 1) {
    return null;
  }

  return processingToken;
}

export async function completeStripeWebhookEvent(
  db,
  {
    eventId,
    processingToken,
    customerId = null,
  }
) {
  if (
    typeof processingToken !== "string" ||
    !processingToken
  ) {
    throw new Error("PROCESSING_TOKEN_REQUIRED");
  }

  if (
    customerId !== null &&
    (
      typeof customerId !== "string" ||
      !/^gid:\/\/shopify\/Customer\/\d+$/.test(customerId)
    )
  ) {
    throw new Error("INVALID_CUSTOMER_ID");
  }

  const result =
    await updateUnboundStripeEvent(db, eventId, {
      where: {
        eventId,
        processingToken,
        status: "processing",
        customerId: null,
      },

      data: {
        status: "processed",
        customerId,
        processedAt: new Date(),
        processingToken: null,
        lastError: null,
      },
    });

  if (result.count !== 1) {
    throw new Error("EVENT_COMPLETION_CONFLICT");
  }

  return true;
}

export async function failStripeWebhookEvent(
  db,
  {
    eventId,
    processingToken,
    errorCode = "PROCESSING_FAILED",
  }
) {
  if (
    typeof processingToken !== "string" ||
    !processingToken
  ) {
    throw new Error("PROCESSING_TOKEN_REQUIRED");
  }

  const safeErrorCode =
    ERROR_CODES.includes(errorCode)
      ? errorCode
      : "PROCESSING_FAILED";

  const result =
    await updateUnboundStripeEvent(db, eventId, {
      where: {
        eventId,
        processingToken,
        status: "processing",
        customerId: null,
      },

      data: {
        status: "failed",
        processingToken: null,
        processedAt: null,
        lastError: safeErrorCode,
      },
    });

  if (result.count !== 1) {
    throw new Error("EVENT_FAILURE_CONFLICT");
  }

  return true;
}
