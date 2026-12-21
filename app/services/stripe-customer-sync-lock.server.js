const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

function validateLockIdentity({
  shop,
  customerId,
  eventId,
  processingToken,
}) {
  if (shop !== ALLOWED_SHOP) {
    throw new Error("INVALID_MARKTBLATT_SHOP");
  }

  if (
    typeof customerId !== "string" ||
    !/^gid:\/\/shopify\/Customer\/\d+$/.test(customerId)
  ) {
    throw new Error("INVALID_CUSTOMER_ID");
  }

  if (
    typeof eventId !== "string" ||
    !/^evt_[A-Za-z0-9]+$/.test(eventId)
  ) {
    throw new Error("INVALID_STRIPE_EVENT");
  }

  if (
    typeof processingToken !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      processingToken
    )
  ) {
    throw new Error("INVALID_PROCESSING_TOKEN");
  }

  return {
    customerId,
    eventId,
    processingToken,
  };
}

async function verifyEventClaim(
  db,
  identity,
  subscriptionId
) {
  if (
    typeof subscriptionId !== "string" ||
    !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)
  ) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  const event =
    await db.stripeWebhookEvent.findUnique({
      where: {
        eventId: identity.eventId,
      },

      select: {
        status: true,
        processingToken: true,
        customerId: true,
        stripeSubscriptionId: true,
      },
    });

  if (
    event?.status !== "processing" ||
    event.processingToken !==
      identity.processingToken ||
    event.customerId !==
      identity.customerId ||
    event.stripeSubscriptionId !==
      subscriptionId
  ) {
    throw new Error("EVENT_CLAIM_CONFLICT");
  }
}

export async function acquireStripeCustomerSyncLock(
  db,
  options
) {
  const identity =
    validateLockIdentity(options);

  const subscriptionId =
    options.stripeSubscriptionId;

  if (
    typeof subscriptionId !== "string" ||
    !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)
  ) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  if (
    !db ||
    typeof db.$transaction !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  try {
    return await db.$transaction(
      async (tx) => {
        /*
         * Bind the verified customer to the
         * claimed event before creating its lock.
         */

        const bound =
          await tx.stripeWebhookEvent.updateMany({
            where: {
              eventId: identity.eventId,
              status: "processing",

              processingToken:
                identity.processingToken,

              stripeSubscriptionId:
                subscriptionId,

              OR: [
                {
                  customerId: null,
                },
                {
                  customerId: identity.customerId,
                },
              ],
            },

            data: {
              customerId: identity.customerId,
            },
          });

        if (bound.count !== 1) {
          throw new Error(
            "EVENT_CUSTOMER_BINDING_CONFLICT"
          );
        }

        /*
         * If lock creation fails, the transaction
         * must also roll back the customer binding.
         */

        await tx.stripeCustomerSyncLock.create({
          data: identity,

          select: {
            customerId: true,
          },
        });

        return {
          acquired: true,
          customerId: identity.customerId,
          eventId: identity.eventId,
        };
      }
    );
  } catch (error) {
    if (error?.code === "P2002") {
      return {
        acquired: false,
        reason: "CUSTOMER_SYNC_LOCK_BUSY",
      };
    }

    throw error;
  }
}

export async function verifyStripeCustomerSyncLock(
  db,
  options
) {
  const identity =
    validateLockIdentity(options);

  if (
    !db ||
    typeof db.stripeCustomerSyncLock?.findUnique !==
      "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  const lock =
    await db.stripeCustomerSyncLock.findUnique({
      where: {
        customerId: identity.customerId,
      },

      select: {
        customerId: true,
        eventId: true,
        processingToken: true,
      },
    });

  if (
    lock?.customerId !== identity.customerId ||
    lock.eventId !== identity.eventId ||
    lock.processingToken !==
      identity.processingToken
  ) {
    return false;
  }

  await verifyEventClaim(
    db,
    identity,
    options.stripeSubscriptionId
  );

  return true;
}

export async function releaseStripeCustomerSyncLock(
  db,
  options
) {
  const identity =
    validateLockIdentity(options);

  if (
    !db ||
    typeof db.$transaction !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  return db.$transaction(
    async (tx) => {
      const event =
        await tx.stripeWebhookEvent.findUnique({
          where: {
            eventId: identity.eventId,
          },

          select: {
            status: true,
            processingToken: true,
            customerId: true,
          },
        });

      /*
       * Only a completed event may release its lock.
       * Failed or uncertain operations retain the lock.
       */

      if (
        event?.status !== "processed" ||
        event.processingToken !== null ||
        event.customerId !== identity.customerId
      ) {
        throw new Error(
          "LOCK_RELEASE_NOT_PERMITTED"
        );
      }

      const result =
        await tx.stripeCustomerSyncLock.deleteMany({
          where: identity,
        });

      if (result.count !== 1) {
        throw new Error(
          "CUSTOMER_SYNC_LOCK_RELEASE_CONFLICT"
        );
      }

      return {
        released: true,
        customerId: identity.customerId,
      };
    }
  );
}

export async function completeStripeEventAndReleaseLock(
  db,
  options
) {
  const identity =
    validateLockIdentity(options);

  const subscriptionId = options.stripeSubscriptionId;

  if (
    typeof subscriptionId !== "string" ||
    !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)
  ) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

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
          where: {
            customerId: identity.customerId,
          },

          select: {
            customerId: true,
            eventId: true,
            processingToken: true,
          },
        });

      if (
        lock?.customerId !== identity.customerId ||
        lock.eventId !== identity.eventId ||
        lock.processingToken !==
          identity.processingToken
      ) {
        throw new Error(
          "CUSTOMER_SYNC_LOCK_CONFLICT"
        );
      }

      const completed =
        await tx.stripeWebhookEvent.updateMany({
          where: {
            eventId: identity.eventId,
            status: "processing",
            processingToken:
              identity.processingToken,

            customerId: identity.customerId,
            stripeSubscriptionId: subscriptionId,
          },

          data: {
            status: "processed",
            customerId: identity.customerId,
            processedAt: new Date(),
            processingToken: null,
            lastError: null,
          },
        });

      if (completed.count !== 1) {
        throw new Error(
          "EVENT_COMPLETION_CONFLICT"
        );
      }

      const released =
        await tx.stripeCustomerSyncLock.deleteMany({
          where: {
            customerId: identity.customerId,
            eventId: identity.eventId,
            processingToken:
              identity.processingToken,
          },
        });

      if (released.count !== 1) {
        throw new Error(
          "CUSTOMER_SYNC_LOCK_RELEASE_CONFLICT"
        );
      }

      return {
        success: true,
        completed: true,
        released: true,
        eventId: identity.eventId,
        customerId: identity.customerId,
      };
    }
  );
}

/*
 * Internal transaction primitive.
 *
 * Only a processing flow that can prove that no
 * external write was attempted may call this function.
 *
 * Never use for an interrupted or uncertain write.
 */
export async function failStripeEventBeforeWriteAndReleaseLock(
  db,
  options
) {
  const identity =
    validateLockIdentity(options);

  const subscriptionId =
    options.stripeSubscriptionId;

  if (
    typeof subscriptionId !== "string" ||
    !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)
  ) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  if (
    !db ||
    typeof db.$transaction !== "function"
  ) {
    throw new Error("DATABASE_REQUIRED");
  }

  const allowedErrors = [
    "STRIPE_API_FAILED",
    "ADMIN_API_FAILED",
    "SYNC_INCOMPLETE",
    "PROCESSING_FAILED",
  ];

  const safeErrorCode =
    allowedErrors.includes(options.errorCode)
      ? options.errorCode
      : "PROCESSING_FAILED";

  return db.$transaction(
    async (tx) => {
      const lock =
        await tx.stripeCustomerSyncLock.findUnique({
          where: {
            customerId: identity.customerId,
          },

          select: {
            customerId: true,
            eventId: true,
            processingToken: true,
          },
        });

      if (
        lock?.customerId !== identity.customerId ||
        lock.eventId !== identity.eventId ||
        lock.processingToken !==
          identity.processingToken
      ) {
        throw new Error(
          "CUSTOMER_SYNC_LOCK_CONFLICT"
        );
      }

      const failed =
        await tx.stripeWebhookEvent.updateMany({
          where: {
            eventId: identity.eventId,
            status: "processing",
            processingToken:
              identity.processingToken,
            customerId:
              identity.customerId,
            stripeSubscriptionId:
              subscriptionId,
          },

          data: {
            status: "failed",
            customerId: null,
            processingToken: null,
            processingStartedAt: null,
            processedAt: null,
            lastError: safeErrorCode,
          },
        });

      if (failed.count !== 1) {
        throw new Error(
          "EVENT_FAILURE_CONFLICT"
        );
      }

      const released =
        await tx.stripeCustomerSyncLock.deleteMany({
          where: {
            customerId: identity.customerId,
            eventId: identity.eventId,
            processingToken:
              identity.processingToken,
          },
        });

      if (released.count !== 1) {
        throw new Error(
          "CUSTOMER_SYNC_LOCK_RELEASE_CONFLICT"
        );
      }

      return {
        success: true,
        failed: true,
        released: true,
        eventId: identity.eventId,
        customerId: identity.customerId,
      };
    }
  );
}
