import {
  TRACKING_AUTH_CONFIG,
} from "./tracking-auth.server.js";

const ALLOWED_SHOP = TRACKING_AUTH_CONFIG.shop;

const PUBLICATION_PATTERN =
  /^gid:\/\/shopify\/Publication\/[1-9]\d{0,19}$/;

const PUBLICATION_INELIGIBLE = new Set([
  "remote_product_missing",
  "product_id_mismatch",
  "remote_product_inactive",
  "not_published",
  "ownership_mismatch",
  "invalid_external_url",
  "product_not_found",
  "local_product_ineligible",
  "status_change_pending",
  "invalid_product_mapping",
]);

const PUBLIC_ERRORS = Object.freeze({
  400: "invalid_request",
  401: "authentication_failed",
  403: "not_allowed",
  405: "method_not_allowed",
  408: "request_timeout",
  413: "request_too_large",
  414: "url_too_long",
  415: "unsupported_media_type",
  429: "rate_limited",
  503: "temporarily_unavailable",
});

function responseHeaders() {
  return new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
}

function failure(status, retryAfterSeconds) {
  if (!Object.hasOwn(PUBLIC_ERRORS, status)) {
    status = 503;
  }

  const headers = responseHeaders();

  if (status === 405) {
    headers.set("Allow", "POST");
  }

  if (
    (status === 429 || status === 503) &&
    Number.isSafeInteger(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    headers.set(
      "Retry-After",
      String(retryAfterSeconds)
    );
  }

  return Response.json(
    {
      success: false,
      error: PUBLIC_ERRORS[status],
    },
    { status, headers }
  );
}

function success() {
  return Response.json(
    { success: true },
    {
      status: 200,
      headers: responseHeaders(),
    }
  );
}

function readConfiguration(env) {
  if (
    env.NODE_ENV !== "production" ||
    env.MARKTBLATT_TRACKING_ENABLED !== "true" ||
    env.MARKTBLATT_SHOP !== ALLOWED_SHOP
  ) {
    return null;
  }

  const publicationId =
    env.MARKTBLATT_TRACKING_PUBLICATION_ID;

  if (
    typeof publicationId !== "string" ||
    !PUBLICATION_PATTERN.test(publicationId)
  ) {
    return null;
  }

  return { publicationId };
}

function configurationUnchanged(env, config) {
  const current = readConfiguration(env);

  return (
    current !== null &&
    current.publicationId === config.publicationId
  );
}

export function createTrackingApi({
  auth,
  readRequest,
  rateLimiter,
  publication,
  storage,
  env = process.env,
} = {}) {
  if (
    typeof auth?.authenticate !== "function" ||
    typeof readRequest !== "function" ||
    typeof rateLimiter?.acquireRequest !== "function" ||
    typeof publication?.check !== "function" ||
    typeof storage?.record !== "function" ||
    !env ||
    typeof env !== "object"
  ) {
    throw new TypeError(
      "Invalid tracking API dependencies."
    );
  }

  async function handle(request) {
    if (!(request instanceof Request)) {
      return failure(400);
    }

    if (request.method !== "POST") {
      return failure(405);
    }

    const config = readConfiguration(env);

    if (!config) {
      return failure(503);
    }

    let slot;

    try {
      slot = rateLimiter.acquireRequest();

      if (slot.allowed !== true) {
        return failure(
          slot.status,
          slot.retryAfterSeconds
        );
      }

      const context =
        await auth.authenticate(request);

      if (context.authenticated !== true) {
        return failure(context.status);
      }

      if (context.shop !== ALLOWED_SHOP) {
        return failure(403);
      }

      if (
        !configurationUnchanged(env, config)
      ) {
        return failure(503);
      }

      const parsed = await readRequest(request);

      if (parsed.valid !== true) {
        return failure(parsed.status);
      }

      const eventLimit = slot.allowEvent({
        shop: context.shop,
        shopifyProductId:
          parsed.event.shopifyProductId,
        eventType: parsed.event.eventType,
      });

      if (eventLimit.allowed !== true) {
        return failure(
          eventLimit.status,
          eventLimit.retryAfterSeconds
        );
      }

      if (
        request.signal.aborted ||
        !configurationUnchanged(env, config)
      ) {
        return failure(503);
      }

      const eligibility =
        await publication.check({
          shop: context.shop,
          admin: context.admin,
          shopifyProductId:
            parsed.event.shopifyProductId,
          publicationId: config.publicationId,
        });

      if (eligibility.eligible !== true) {
        if (
          eligibility.reason ===
          "publication_check_busy"
        ) {
          return failure(429, 1);
        }

        if (
          PUBLICATION_INELIGIBLE.has(
            eligibility.reason
          )
        ) {
          return failure(403);
        }

        // Unknown and infrastructure failures
        // must never be treated as success.
        return failure(503);
      }

      if (
        request.signal.aborted ||
        !configurationUnchanged(env, config)
      ) {
        return failure(503);
      }

      const result = await storage.record({
        shop: context.shop,
        payload: parsed.payload,
        publication: eligibility,
      });

      if (
        result.accepted === true &&
        (
          (
            result.counted === true &&
            result.reason === "recorded"
          ) ||
          (
            result.counted === false &&
            result.reason === "duplicate_event"
          )
        )
      ) {
        // Do not expose internal product information
        // or whether the event was a duplicate.
        return success();
      }

      if (result.reason === "product_ineligible") {
        return failure(403);
      }

      return failure(503);

    } catch {
      // Never return raw errors, request URLs,
      // visitor identities or credentials.
      return failure(503);

    } finally {
      if (slot?.allowed === true) {
        slot.release();
      }
    }
  }

  function methodNotAllowed() {
    return failure(405);
  }

  return Object.freeze({
    handle,
    methodNotAllowed,
  });
}
