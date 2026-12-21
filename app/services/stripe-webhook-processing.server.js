import {
  acquireStripeCustomerSyncLock,
  verifyStripeCustomerSyncLock,
  failStripeEventBeforeWriteAndReleaseLock,
  completeStripeEventAndReleaseLock,
} from "./stripe-customer-sync-lock.server.js";

import {
  resolveStripeWebhookCustomer,
  resolveStripeCustomerTagDecision,
} from "./stripe-webhook-customer.server.js";

import {
  withStripeCustomerLock,
} from "./stripe-customer-lock.server.js";

import {
  applyBusinessCustomerTag,
} from "./customer-tags.server.js";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

export async function previewStripeWebhookProcessing(
  {
    db,
    record,
    loadAdmin,
  },
  {
    resolveCustomer = resolveStripeWebhookCustomer,
    resolveDecision = resolveStripeCustomerTagDecision,
    withCustomerLock = withStripeCustomerLock,
    applyTag = applyBusinessCustomerTag,
  } = {}
) {
  if (
    !record ||
    typeof record.eventId !== "string" ||
    !/^evt_[A-Za-z0-9]+$/.test(record.eventId)
  ) {
    throw new Error("INVALID_STRIPE_EVENT");
  }

  if (
    record.status !== "processing" ||
    typeof record.processingToken !== "string" ||
    !record.processingToken
  ) {
    throw new Error("EVENT_NOT_CLAIMED");
  }

  if (
    typeof record.stripeSubscriptionId !== "string" ||
    !/^sub_[A-Za-z0-9]+$/.test(
      record.stripeSubscriptionId
    )
  ) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  if (typeof loadAdmin !== "function") {
    throw new Error("ADMIN_API_FAILED");
  }

  const customer =
    await resolveCustomer(
      record.stripeSubscriptionId
    );

  if (customer?.type === "ignored") {
    return {
      success: true,
      ignored: true,
      dryRun: true,
      reason: "FOREIGN_SHOP",
    };
  }

  if (
    customer?.type !== "marktblatt" ||
    customer.shop !== ALLOWED_SHOP ||
    typeof customer.customerId !== "string" ||
    !/^gid:\/\/shopify\/Customer\/\d+$/.test(
      customer.customerId
    ) ||
    customer.stripeSubscriptionId !==
      record.stripeSubscriptionId
  ) {
    throw new Error("CUSTOMER_UNRESOLVED");
  }

  const locked =
    await withCustomerLock(
      db,
      {
        shop: ALLOWED_SHOP,
        customerId: customer.customerId,
      },
      async (tx) => {
        const currentEvent =
          await tx.stripeWebhookEvent.findUnique({
            where: {
              eventId: record.eventId,
            },
            select: {
              status: true,
              processingToken: true,
              stripeSubscriptionId: true,
            },
          });

        if (
          currentEvent?.status !== "processing" ||
          currentEvent.processingToken !==
            record.processingToken ||
          currentEvent.stripeSubscriptionId !==
            record.stripeSubscriptionId
        ) {
          throw new Error("EVENT_CLAIM_CONFLICT");
        }

        const decision =
          await resolveDecision(customer);

        if (
          decision?.shop !== ALLOWED_SHOP ||
          decision.customerId !== customer.customerId ||
          !["add", "remove", "unchanged"].includes(
            decision.tagDecision
          )
        ) {
          throw new Error("SYNC_INCOMPLETE");
        }

        if (decision.complete !== true) {
          return {
            success: false,
            dryRun: true,
            changed: false,
            customerId: customer.customerId,
            reason: "SYNC_INCOMPLETE",
          };
        }

        if (decision.tagDecision === "unchanged") {
          return {
            success: true,
            dryRun: true,
            changed: false,
            customerId: customer.customerId,
            decision: "unchanged",
          };
        }

        const admin =
          await loadAdmin(ALLOWED_SHOP);

        const result =
          await applyTag({
            admin,
            shop: ALLOWED_SHOP,
            customerId: customer.customerId,
            decision: decision.tagDecision,
            complete: true,

            // Writing is deliberately disabled.
            dryRun: true,
          });

        if (
          result?.success !== true ||
          result.changed !== false ||
          result.decision !== decision.tagDecision
        ) {
          throw new Error("DRY_RUN_RESULT_INVALID");
        }

        return {
          success: true,
          dryRun: true,
          changed: false,
          customerId: customer.customerId,
          decision: decision.tagDecision,
          wouldChange:
            result.wouldChange === true,
          tagPresent:
            result.tagPresent,
        };
      }
    );

  if (locked?.acquired !== true) {
    return {
      success: false,
      dryRun: true,
      changed: false,
      reason: "CUSTOMER_LOCK_BUSY",
    };
  }

  return locked.result;
}

export async function prepareLockedStripeWebhookProcessing(
  {
    db,
    record,
    loadAdmin,
  },
  {
    resolveCustomer = resolveStripeWebhookCustomer,
    resolveDecision = resolveStripeCustomerTagDecision,
    acquireLock = acquireStripeCustomerSyncLock,
    verifyLock = verifyStripeCustomerSyncLock,
    failBeforeWrite = failStripeEventBeforeWriteAndReleaseLock,
    applyTag = applyBusinessCustomerTag,
  } = {}
) {
  if (
    !record ||
    typeof record.eventId !== "string" ||
    !/^evt_[A-Za-z0-9]+$/.test(record.eventId)
  ) {
    throw new Error("INVALID_STRIPE_EVENT");
  }

  if (
    record.status !== "processing" ||
    typeof record.processingToken !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      record.processingToken
    )
  ) {
    throw new Error("EVENT_NOT_CLAIMED");
  }

  if (
    typeof record.stripeSubscriptionId !== "string" ||
    !/^sub_[A-Za-z0-9]+$/.test(
      record.stripeSubscriptionId
    )
  ) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  if (
    !db ||
    typeof db.stripeWebhookEvent?.findUnique !==
      "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  if (typeof loadAdmin !== "function") {
    throw new Error("ADMIN_API_FAILED");
  }

  const currentEvent =
    await db.stripeWebhookEvent.findUnique({
      where: {
        eventId: record.eventId,
      },

      select: {
        status: true,
        processingToken: true,
        stripeSubscriptionId: true,
        customerId: true,
      },
    });

  if (
    currentEvent?.status !== "processing" ||
    currentEvent.processingToken !==
      record.processingToken ||
    currentEvent.stripeSubscriptionId !==
      record.stripeSubscriptionId ||
    currentEvent.customerId !== null
  ) {
    throw new Error("EVENT_CLAIM_CONFLICT");
  }

  const customer =
    await resolveCustomer(
      record.stripeSubscriptionId
    );

  if (customer?.type === "ignored") {
    return {
      success: true,
      ignored: true,
      dryRun: true,
      changed: false,
      lockAcquired: false,
      reason: "FOREIGN_SHOP",
    };
  }

  if (
    customer?.type !== "marktblatt" ||
    customer.shop !== ALLOWED_SHOP ||
    typeof customer.customerId !== "string" ||
    !/^gid:\/\/shopify\/Customer\/\d+$/.test(
      customer.customerId
    ) ||
    customer.stripeSubscriptionId !==
      record.stripeSubscriptionId
  ) {
    throw new Error("CUSTOMER_UNRESOLVED");
  }

  const identity = {
    shop: ALLOWED_SHOP,
    customerId: customer.customerId,
    eventId: record.eventId,
    stripeSubscriptionId:
      record.stripeSubscriptionId,
    processingToken:
      record.processingToken,
  };

  const locked =
    await acquireLock(db, identity);

  if (locked?.acquired !== true) {
    return {
      success: false,
      dryRun: true,
      changed: false,
      lockAcquired: false,
      reason: "CUSTOMER_SYNC_LOCK_BUSY",
    };
  }

  /*
   * From this point on, retain the durable lock.
   * Do not use the general event failure handler.
   */

  const blocked = (reason) => ({
    success: false,
    dryRun: true,
    changed: false,
    lockAcquired: true,
    lockRetained: true,
    customerId: identity.customerId,
    reason,
  });

  async function releaseBeforeWrite(errorCode) {
    try {
      if (await verifyLock(db, identity) !== true) {
        return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
      }

      const result = await failBeforeWrite(db, {
        ...identity,
        errorCode,
      });

      if (
        result?.success !== true ||
        result.failed !== true ||
        result.released !== true ||
        result.eventId !== identity.eventId ||
        result.customerId !== identity.customerId
      ) {
        return {
          ...blocked("FAILURE_RELEASE_UNCONFIRMED"),
          lockRetained: null,
          retryAllowed: false,
        };
      }

      return {
        success: false,
        dryRun: true,
        changed: false,
        lockAcquired: true,
        lockRetained: false,
        released: true,
        retryAllowed: true,
        customerId: identity.customerId,
        reason: errorCode,
      };
    } catch {
      return {
        ...blocked("FAILURE_RELEASE_UNCONFIRMED"),
        lockRetained: null,
        retryAllowed: false,
      };
    }
  }


  try {
    if (
      await verifyLock(db, identity) !== true
    ) {
      return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
    }

    let decision;

    try {
      decision = await resolveDecision(customer);
    } catch {
      return releaseBeforeWrite("STRIPE_API_FAILED");
    }

    if (
      decision?.complete !== true ||
      decision.shop !== ALLOWED_SHOP ||
      decision.customerId !== identity.customerId ||
      !["add", "remove", "unchanged"].includes(
        decision.tagDecision
      )
    ) {
      return releaseBeforeWrite("SYNC_INCOMPLETE");
    }

    if (
      await verifyLock(db, identity) !== true
    ) {
      return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
    }

    if (decision.tagDecision === "unchanged") {
      return {
        success: true,
        dryRun: true,
        changed: false,
        lockAcquired: true,
        lockRetained: true,
        customerId: identity.customerId,
        decision: "unchanged",
        wouldChange: false,
      };
    }

    let admin;

    try {
      admin = await loadAdmin(ALLOWED_SHOP);
    } catch {
      return releaseBeforeWrite("ADMIN_API_FAILED");
    }

    if (
      await verifyLock(db, identity) !== true
    ) {
      return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
    }

    const result =
      await applyTag({
        admin,
        shop: ALLOWED_SHOP,
        customerId: identity.customerId,
        decision: decision.tagDecision,
        complete: true,

        // External writes remain disabled.
        dryRun: true,
      });

    if (
      result?.success !== true ||
      result.changed !== false ||
      result.decision !== decision.tagDecision ||
      typeof result.tagPresent !== "boolean"
    ) {
      return blocked("DRY_RUN_RESULT_INVALID");
    }

    if (
      await verifyLock(db, identity) !== true
    ) {
      return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
    }

    return {
      success: true,
      dryRun: true,
      changed: false,
      lockAcquired: true,
      lockRetained: true,
      customerId: identity.customerId,
      decision: decision.tagDecision,
      wouldChange:
        result.wouldChange === true,
      tagPresent: result.tagPresent,
    };

  } catch {
    return blocked("LOCKED_PROCESSING_FAILED");
  }
}

/*
 * Production processing entry point.
 *
 * Not connected to the webhook route yet.
 * External writes require explicit server-side enablement.
 */
export async function processLockedStripeWebhookEvent(
  {
    db,
    record,
    loadAdmin,
  },
  {
    prepare = prepareLockedStripeWebhookProcessing,
    resolveCustomer = resolveStripeWebhookCustomer,
    resolveDecision = resolveStripeCustomerTagDecision,
    verifyLock = verifyStripeCustomerSyncLock,
    applyTag = applyBusinessCustomerTag,
    completeEvent = completeStripeEventAndReleaseLock,
    failBeforeWrite = failStripeEventBeforeWriteAndReleaseLock,
  } = {}
) {
  if (
    process.env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED !== "true"
  ) {
    return {
      success: false,
      changed: false,
      reason: "CUSTOMER_TAG_WRITES_DISABLED",
    };
  }

  const prepared = await prepare({
    db,
    record,
    loadAdmin,
  });

  if (
    prepared?.success !== true ||
    prepared.ignored === true
  ) {
    return prepared;
  }

  if (
    prepared.dryRun !== true ||
    prepared.changed !== false ||
    prepared.lockAcquired !== true ||
    prepared.lockRetained !== true ||
    typeof prepared.customerId !== "string" ||
    !/^gid:\/\/shopify\/Customer\/\d+$/.test(
      prepared.customerId
    )
  ) {
    throw new Error("INVALID_PREPARATION_RESULT");
  }

  const identity = {
    shop: ALLOWED_SHOP,
    customerId: prepared.customerId,
    eventId: record.eventId,
    stripeSubscriptionId:
      record.stripeSubscriptionId,
    processingToken:
      record.processingToken,
  };

  let writeAttempted = false;
  let completionAttempted = false;

  const blocked = (reason) => ({
    success: false,
    changed: null,
    lockRetained: null,
    retryAllowed: false,
    writeAttempted,
    completionAttempted,
    reason,
  });

  async function verifyLockSafely() {
    try {
      return (await verifyLock(db, identity)) === true;
    } catch {
      return false;
    }
  }

  async function releaseWithoutWrite(reason) {
    if (
      writeAttempted ||
      completionAttempted
    ) {
      return blocked("UNSAFE_RELEASE_BLOCKED");
    }

    try {
      if (
        await verifyLockSafely() !== true
      ) {
        return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
      }

      const released = await failBeforeWrite(db, {
        ...identity,
        errorCode: "SYNC_INCOMPLETE",
      });

      if (
        released?.success !== true ||
        released.failed !== true ||
        released.released !== true ||
        released.eventId !== identity.eventId ||
        released.customerId !== identity.customerId
      ) {
        return blocked("FAILURE_RELEASE_UNCONFIRMED");
      }

      return {
        success: false,
        changed: false,
        released: true,
        lockRetained: false,
        retryAllowed: true,
        reason,
      };
    } catch {
      return blocked("FAILURE_RELEASE_UNCONFIRMED");
    }
  }

  try {
    if (
      await verifyLockSafely() !== true
    ) {
      return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
    }

    /*
     * Do not use the previous dry-run decision
     * as authorization for an external write.
     */
    const customer = await resolveCustomer(
      identity.stripeSubscriptionId
    );

    if (
      customer?.type !== "marktblatt" ||
      customer.shop !== ALLOWED_SHOP ||
      customer.customerId !== identity.customerId ||
      customer.stripeSubscriptionId !==
        identity.stripeSubscriptionId
    ) {
      return releaseWithoutWrite(
        "CUSTOMER_UNRESOLVED"
      );
    }

    const admin = await loadAdmin(ALLOWED_SHOP);

    const decision =
      await resolveDecision(customer);

    if (
      decision?.complete !== true ||
      decision.shop !== ALLOWED_SHOP ||
      decision.customerId !== identity.customerId ||
      !["add", "remove", "unchanged"].includes(
        decision.tagDecision
      )
    ) {
      return releaseWithoutWrite("SYNC_INCOMPLETE");
    }

    if (decision.tagDecision === "remove") {
      if (
        process.env.STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED !== "true" ||
        process.env.STRIPE_WEBHOOK_ENABLED !== "true"
      ) {
        return releaseWithoutWrite(
          "CUSTOMER_TAG_REMOVAL_DISABLED"
        );
      }

      if (
        prepared.decision !== "remove" ||
        !Number.isSafeInteger(decision.subscriptionCount) ||
        decision.subscriptionCount < 1 ||
        decision.validSubscriptionCount !== 0
      ) {
        return releaseWithoutWrite(
          "SYNC_INCOMPLETE"
        );
      }
    }

    if (decision.tagDecision === "unchanged") {
      return releaseWithoutWrite(
        "SUBSCRIPTION_STATUS_UNCERTAIN"
      );
    }

    if (
      await verifyLockSafely() !== true
    ) {
      return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
    }

    if (
      process.env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED !== "true"
    ) {
      return releaseWithoutWrite(
        "CUSTOMER_TAG_WRITES_DISABLED"
      );
    }

    if (
      decision.tagDecision === "remove" &&
      (
        process.env.STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED !== "true" ||
        process.env.STRIPE_WEBHOOK_ENABLED !== "true"
      )
    ) {
      return releaseWithoutWrite(
        "CUSTOMER_TAG_REMOVAL_DISABLED"
      );
    }

    const expectedTagPresent =
      decision.tagDecision === "add";

    /*
     * From this point on, never release through
     * the pre-write failure handler.
     */
    writeAttempted = true;

    const result = await applyTag({
      admin,
      shop: ALLOWED_SHOP,
      customerId: identity.customerId,
      decision: decision.tagDecision,
      complete: true,
      dryRun: false,
    });

    if (
      result?.success !== true ||
      result.decision !== decision.tagDecision ||
      result.tagPresent !== expectedTagPresent ||
      typeof result.changed !== "boolean"
    ) {
      return blocked("TAG_WRITE_UNCONFIRMED");
    }

    if (
      await verifyLockSafely() !== true
    ) {
      return blocked("CUSTOMER_SYNC_LOCK_CONFLICT");
    }

    completionAttempted = true;

    const completed =
      await completeEvent(db, identity);

    if (
      completed?.success !== true ||
      completed.completed !== true ||
      completed.released !== true ||
      completed.eventId !== identity.eventId ||
      completed.customerId !== identity.customerId
    ) {
      return blocked("EVENT_COMPLETION_UNCONFIRMED");
    }

    return {
      success: true,
      completed: true,
      released: true,
      lockRetained: false,
      changed: result.changed,
      tagPresent: expectedTagPresent,
      decision: decision.tagDecision,
      customerId: identity.customerId,
    };

  } catch {
    if (
      writeAttempted ||
      completionAttempted
    ) {
      return blocked("WRITE_OR_COMPLETION_UNCONFIRMED");
    }

    return releaseWithoutWrite(
      "PRE_WRITE_PROCESSING_FAILED"
    );
  }
}
