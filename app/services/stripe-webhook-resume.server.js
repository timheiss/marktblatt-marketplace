import {
  STRIPE_RECOVERY_MIN_AGE_MS,
} from "./stripe-webhook-recovery.server.js";

export async function prepareStripeEventRecovery(
  db,
  eventId,
  {
    now = Date.now(),
  } = {}
) {
  if (
    !db ||
    typeof db.stripeWebhookEvent?.findUnique !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  if (
    typeof eventId !== "string" ||
    !/^evt_[A-Za-z0-9]+$/.test(eventId)
  ) {
    throw new Error("INVALID_STRIPE_EVENT");
  }

  if (
    !Number.isSafeInteger(now) ||
    now <= STRIPE_RECOVERY_MIN_AGE_MS ||
    !Number.isFinite(new Date(now).getTime())
  ) {
    throw new Error("INVALID_RECOVERY_TIME");
  }

  const record =
    await db.stripeWebhookEvent.findUnique({
      where: {
        eventId,
      },

      select: {
        eventId: true,
        eventType: true,
        stripeSubscriptionId: true,
        customerId: true,
        status: true,
        attempts: true,
        processingToken: true,
        processingStartedAt: true,
        updatedAt: true,
      },
    });

  const blocked = (reason) => ({
    eventId,
    readOnly: true,
    recoveryCandidate: false,
    canResume: false,
    reason,
  });

  if (!record) {
    return blocked("EVENT_NOT_FOUND");
  }

  if (record.eventId !== eventId) {
    throw new Error("EVENT_RECOVERY_CONFLICT");
  }

  if (record.status !== "processing") {
    return blocked("EVENT_NOT_PROCESSING");
  }

  if (
    !Number.isSafeInteger(record.attempts) ||
    record.attempts < 1
  ) {
    return blocked("INVALID_ATTEMPT_COUNT");
  }

  if (record.attempts >= 10) {
    return blocked("ATTEMPT_LIMIT_REACHED");
  }

  if (
    typeof record.processingToken !== "string" ||
    !record.processingToken
  ) {
    return blocked("PROCESSING_TOKEN_MISSING");
  }

  if (
    !(record.processingStartedAt instanceof Date) ||
    !Number.isFinite(
      record.processingStartedAt.getTime()
    )
  ) {
    return blocked("PROCESSING_START_INVALID");
  }

  if (
    !(record.updatedAt instanceof Date) ||
    !Number.isFinite(
      record.updatedAt.getTime()
    )
  ) {
    return blocked("EVENT_UPDATE_TIME_INVALID");
  }

  const startedAt =
    record.processingStartedAt.getTime();

  const updatedAt =
    record.updatedAt.getTime();

  if (
    startedAt > now ||
    updatedAt > now
  ) {
    return blocked("EVENT_TIME_CONFLICT");
  }

  const lastActivityAt =
    Math.max(startedAt, updatedAt);

  const ageMs =
    now - lastActivityAt;

  if (ageMs < STRIPE_RECOVERY_MIN_AGE_MS) {
    return blocked("RECOVERY_TOO_EARLY");
  }

  if (
    typeof record.stripeSubscriptionId !== "string" ||
    !/^sub_[A-Za-z0-9]+$/.test(
      record.stripeSubscriptionId
    )
  ) {
    return blocked("SUBSCRIPTION_UNRESOLVED");
  }

  if (
    typeof db.stripeCustomerSyncLock?.findUnique !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  const lock =
    await db.stripeCustomerSyncLock.findUnique({
      where: { eventId },
      select: {
        eventId: true,
        customerId: true,
        processingToken: true,
      },
    });

  let lockState;

  if (record.customerId === null && lock === null) {
    lockState = "unbound";
  } else if (record.customerId !== null && lock === null) {
    lockState = "missing";
  } else if (
    lock !== null &&
    lock.eventId === eventId &&
    typeof record.customerId === "string" &&
    /^gid:\/\/shopify\/Customer\/\d+$/.test(record.customerId) &&
    lock.customerId === record.customerId &&
    lock.processingToken === record.processingToken
  ) {
    lockState = "matched";
  } else {
    lockState = "conflict";
  }

  if (
    lockState === "missing" ||
    lockState === "conflict"
  ) {
    return {
      ...blocked("CUSTOMER_SYNC_LOCK_INCONSISTENT"),
      lockState,
      requiresManualReview: true,
    };
  }

  return {
    eventId,
    eventType: record.eventType,
    stripeSubscriptionId:
      record.stripeSubscriptionId,

    readOnly: true,
    recoveryCandidate: true,
    lockState,

    // Age alone cannot prove that a worker stopped.
    canResume: false,

    reason: "WORKER_TERMINATION_UNVERIFIED",

    attempts: record.attempts,

    processingStartedAt:
      record.processingStartedAt.toISOString(),

    updatedAt:
      record.updatedAt.toISOString(),

    ageMs,

    requiresWorkerTermination: true,
    requiresFreshStripeRead: true,
    requiresCustomerTagVerification: true,
  };
}
