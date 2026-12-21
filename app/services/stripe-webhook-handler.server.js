const MAX_BODY_BYTES = 1024 * 1024;

function jsonResponse(status, body) {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function extractSubscriptionId(event) {
  const object = event.data?.object;

  if (!object) {
    throw new Error("INVALID_EVENT_OBJECT");
  }

  let reference = null;

  if (
    event.type.startsWith(
      "customer.subscription."
    )
  ) {
    if (object.object !== "subscription") {
      throw new Error("INVALID_EVENT_OBJECT");
    }

    reference = object.id;
  } else {
    if (object.object !== "invoice") {
      throw new Error("INVALID_EVENT_OBJECT");
    }

    reference =
      object.parent?.subscription_details?.subscription ??
      object.subscription ??
      null;
  }

  const id =
    typeof reference === "string"
      ? reference
      : reference?.id ?? null;

  if (id === null) {
    if (
      event.type.startsWith("customer.subscription.")
    ) {
      throw new Error("INVALID_SUBSCRIPTION_ID");
    }

    return null;
  }

  if (typeof id !== "string" || !/^sub_[A-Za-z0-9]+$/.test(id)) {
    throw new Error("INVALID_SUBSCRIPTION_ID");
  }

  return id;
}

async function readRawBody(request) {
  if (!request.body) {
    throw new Error("EMPTY_BODY");
  }

  const reader = request.body.getReader();
  const chunks = [];

  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      total += value.byteLength;

      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error("BODY_TOO_LARGE");
      }

      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    throw new Error("EMPTY_BODY");
  }

  return Buffer.concat(chunks, total);
}

export const loader = async () => {
  return new Response(null, {
    status: 405,
    headers: {
      Allow: "POST",
      "Cache-Control": "no-store",
    },
  });
};

export function createStripeWebhookAction({
  db,
  verifyStripeWebhook,
  STRIPE_API_VERSION,
  STRIPE_EVENT_TYPES,
  registerStripeWebhookEvent,
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  failStripeWebhookEvent,
  processLockedStripeWebhookEvent,
  loadMarktblattAdmin,
  env = process.env,
}) {
  return async ({ request }) => {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: {
        Allow: "POST",
        "Cache-Control": "no-store",
      },
    });
  }

  if (
    env.STRIPE_WEBHOOK_ENABLED !== "true"
  ) {
    return jsonResponse(503, {
      success: false,
      error: "WEBHOOK_DISABLED",
    });
  }

  const signature =
    request.headers.get("stripe-signature");

  if (!signature) {
    return jsonResponse(400, {
      success: false,
      error: "SIGNATURE_REQUIRED",
    });
  }

  let rawBody;

  try {
    rawBody = await readRawBody(request);
  } catch (error) {
    return jsonResponse(
      error.message === "BODY_TOO_LARGE"
        ? 413
        : 400,
      {
        success: false,
        error: "INVALID_REQUEST_BODY",
      }
    );
  }

  let event;

  try {
    event = verifyStripeWebhook(
      rawBody,
      signature
    );
  } catch {
    return jsonResponse(400, {
      success: false,
      error: "INVALID_STRIPE_EVENT",
    });
  }

  if (
    event.account ||
    event.context ||
    event.api_version !== STRIPE_API_VERSION
  ) {
    return jsonResponse(400, {
      success: false,
      error: "UNSUPPORTED_STRIPE_EVENT",
    });
  }

  if (!STRIPE_EVENT_TYPES.includes(event.type)) {
    return jsonResponse(200, {
      success: true,
      ignored: true,
    });
  }

  let subscriptionId;

  try {
    subscriptionId =
      extractSubscriptionId(event);
  } catch {
    return jsonResponse(400, {
      success: false,
      error: "INVALID_EVENT_OBJECT",
    });
  }

  /*
   * Standalone invoices have no subscription
   * to synchronize.
   */
  if (subscriptionId === null) {
    return jsonResponse(200, {
      success: true,
      ignored: true,
    });
  }

  try {
    const record =
      await registerStripeWebhookEvent(
        db,
        event,
        subscriptionId
      );

    if (record.status === "processed") {
      const remainingLock =
        await db.stripeCustomerSyncLock.findUnique({
          where: {
            eventId: record.eventId,
          },
          select: {
            eventId: true,
          },
        });

      if (
        record.processingToken !== null ||
        record.stripeSubscriptionId !== subscriptionId ||
        !(record.processedAt instanceof Date) ||
        !Number.isFinite(record.processedAt.getTime()) ||
        remainingLock !== null
      ) {
        return jsonResponse(503, {
          success: false,
          error: "EVENT_COMPLETION_UNCONFIRMED",
        });
      }

      return jsonResponse(200, {
        success: true,
        duplicate: true,
      });
    }

    /*
     * Do not claim events while writes are disabled.
     */
    if (
      env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED !== "true"
    ) {
      return jsonResponse(503, {
        success: false,
        stored: true,
        error: "CUSTOMER_TAG_WRITES_DISABLED",
      });
    }

    const processingToken =
      await claimStripeWebhookEvent(
        db,
        record.eventId
      );

    if (!processingToken) {
      return jsonResponse(503, {
        success: false,
        error: "EVENT_NOT_AVAILABLE",
      });
    }

    const claimedRecord = {
      ...record,
      status: "processing",
      processingToken,
    };

    let result;

    try {
      result =
        await processLockedStripeWebhookEvent({
          db,
          record: claimedRecord,
          loadAdmin: loadMarktblattAdmin,
        });
    } catch {
      /*
       * The general failure handler only accepts
       * events without a durable customer binding.
       *
       * Never release a durable customer lock here.
       */
      try {
        await failStripeWebhookEvent(db, {
          eventId: record.eventId,
          processingToken,
          errorCode: "PROCESSING_FAILED",
        });
      } catch {
        console.error(
          "STRIPE_WEBHOOK: EVENT_STATE_UNCONFIRMED"
        );
      }

      return jsonResponse(503, {
        success: false,
        error: "PROCESSING_FAILED",
      });
    }

    if (
      result?.success === true &&
      result.ignored === true &&
      result.lockAcquired === false
    ) {
      await completeStripeWebhookEvent(db, {
        eventId: record.eventId,
        processingToken,
      });
    } else if (
      result?.success === true &&
      result.completed === true &&
      result.released === true
    ) {
      // The locked processor completed the event.
    } else {
      /*
       * Only explicitly known pre-lock failures
       * may use the general failure handler.
       */
      if (
        (
          result?.reason === "CUSTOMER_SYNC_LOCK_BUSY" &&
          result.lockAcquired === false
        ) ||
        result?.reason === "CUSTOMER_TAG_WRITES_DISABLED"
      ) {
        try {
          await failStripeWebhookEvent(db, {
            eventId: record.eventId,
            processingToken,
            errorCode: "PROCESSING_FAILED",
          });
        } catch {
          console.error(
            "STRIPE_WEBHOOK: EVENT_STATE_UNCONFIRMED"
          );
        }
      }

      return jsonResponse(503, {
        success: false,
        error: "EVENT_NOT_COMPLETED",
      });
    }

    /*
     * Confirm persisted completion before acknowledging.
     */
    const confirmed =
      await db.stripeWebhookEvent.findUnique({
        where: {
          eventId: record.eventId,
        },

        select: {
          status: true,
          processingToken: true,
          stripeSubscriptionId: true,
          processedAt: true,
        },
      });

    const remainingLock =
      await db.stripeCustomerSyncLock.findUnique({
        where: {
          eventId: record.eventId,
        },

        select: {
          eventId: true,
        },
      });

    if (
      confirmed?.status !== "processed" ||
      confirmed.processingToken !== null ||
      confirmed.stripeSubscriptionId !== subscriptionId ||
      !(confirmed.processedAt instanceof Date) ||
      !Number.isFinite(confirmed.processedAt.getTime()) ||
      remainingLock !== null
    ) {
      return jsonResponse(503, {
        success: false,
        error: "EVENT_COMPLETION_UNCONFIRMED",
      });
    }

    return jsonResponse(200, {
      success: true,
    });

  } catch {
    console.error(
      "STRIPE_WEBHOOK: EVENT_PROCESSING_FAILED"
    );

    return jsonResponse(503, {
      success: false,
      error: "EVENT_PROCESSING_FAILED",
    });
  }
};
}
