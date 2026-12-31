import {
  createTrackingOperationLimit,
} from "./tracking-operation-limit.server.js";

export const TRACKING_AUTH_CONFIG = Object.freeze({
  shop: "0yr6cb-b4.myshopify.com",
  pathPrefix: "/apps/marktblatt",
  maxTimestampAgeSeconds: 300,
  maxFutureSeconds: 30,
  maxUrlLength: 4096,
});

function denied(status, reason) {
  return {
    authenticated: false,
    status,
    reason,
  };
}

export function createTrackingAuthService({
  authenticateProxy,
  now = Date.now,
} = {}) {
  if (typeof authenticateProxy !== "function") {
    throw new TypeError("Invalid proxy authenticator.");
  }

  const operationLimit = createTrackingOperationLimit({
    maxConcurrent: 2,
    timeoutMs: 5000,
  });

  async function authenticate(request) {
    if (!(request instanceof Request)) {
      return denied(400, "invalid_request");
    }

    if (request.method !== "POST") {
      return denied(405, "method_not_allowed");
    }

    if (
      request.url.length >
      TRACKING_AUTH_CONFIG.maxUrlLength
    ) {
      return denied(414, "url_too_long");
    }

    let url;

    try {
      url = new URL(request.url);
    } catch {
      return denied(400, "invalid_url");
    }

    const params = url.searchParams;
    const seen = new Set();

    for (const [key] of params) {
      if (seen.has(key)) {
        return denied(400, "duplicate_parameter");
      }

      seen.add(key);
    }

    const shop = params.get("shop");
    const signature = params.get("signature");
    const timestamp = params.get("timestamp");
    const pathPrefix = params.get("path_prefix");

    if (shop !== TRACKING_AUTH_CONFIG.shop) {
      return denied(403, "invalid_shop");
    }

    if (
      typeof signature !== "string" ||
      !/^[0-9a-f]{64}$/i.test(signature)
    ) {
      return denied(401, "invalid_signature");
    }

    if (
      pathPrefix !== TRACKING_AUTH_CONFIG.pathPrefix
    ) {
      return denied(403, "invalid_proxy_prefix");
    }

    if (
      typeof timestamp !== "string" ||
      !/^[1-9]\d{0,11}$/.test(timestamp)
    ) {
      return denied(401, "invalid_timestamp");
    }

    function timestampValid() {
      const currentTime = now();

      if (
        typeof currentTime !== "number" ||
        !Number.isFinite(currentTime) ||
        currentTime < 0
      ) {
        return false;
      }

      const age =
        Math.floor(currentTime / 1000) -
        Number(timestamp);

      return (
        age <=
          TRACKING_AUTH_CONFIG.maxTimestampAgeSeconds &&
        age >=
          -TRACKING_AUTH_CONFIG.maxFutureSeconds
      );
    }

    try {
      if (!timestampValid()) {
        return denied(401, "timestamp_out_of_range");
      }

      // Delegate cryptographic verification and session
      // handling to the installed Shopify authenticator.
      const context =
        await operationLimit.run(() => authenticateProxy(request));

      if (!context?.session) {
        return denied(503, "session_unavailable");
      }

      if (
        context.session.shop !==
        TRACKING_AUTH_CONFIG.shop
      ) {
        return denied(403, "session_shop_mismatch");
      }

      if (context.session.isOnline !== false) {
        return denied(403, "invalid_session_type");
      }

      if (
        typeof context.admin?.graphql !== "function"
      ) {
        return denied(503, "admin_unavailable");
      }

      if (!timestampValid()) {
        return denied(401, "timestamp_out_of_range");
      }

      return {
        authenticated: true,
        shop: TRACKING_AUTH_CONFIG.shop,
        admin: context.admin,
      };
    } catch (error) {
      if (
        error instanceof Response &&
        [400, 401, 403].includes(error.status)
      ) {
        return denied(401, "proxy_authentication_failed");
      }

      return denied(503, "authentication_unavailable");
    }
  }

  return Object.freeze({
    authenticate,
  });
}
