import { performance } from "node:perf_hooks";

import {
  TRACKING_EVENT_TYPES,
} from "./tracking-core.server.js";

export const TRACKING_RATE_LIMIT_CONFIG = Object.freeze({
  windowMs: 60_000,
  globalRequests: 600,
  maxConcurrentRequests: 8,
  productViews: 120,
  outboundClicks: 60,
  maxProductKeys: 5_000,
});

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

const PRODUCT_PATTERN =
  /^gid:\/\/shopify\/Product\/[1-9]\d{0,19}$/;

function denied(reason, retryAfterSeconds = 1, status = 429) {
  return {
    allowed: false,
    status,
    reason,
    retryAfterSeconds,
  };
}

export function createTrackingRateLimiter({
  now = () => performance.now(),
  config = {},
} = {}) {
  const limits = Object.freeze({
    ...TRACKING_RATE_LIMIT_CONFIG,
    ...config,
  });

  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(TRACKING_RATE_LIMIT_CONFIG, key)) {
      throw new TypeError("Unknown rate limit setting.");
    }
  }

  for (const value of Object.values(limits)) {
    if (
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new TypeError("Invalid rate limit setting.");
    }
  }

  if (typeof now !== "function") {
    throw new TypeError("Invalid clock.");
  }

  let lastTime = -1;
  let activeRequests = 0;
  let globalWindow = null;
  let lastSweep = null;

  const productWindows = new Map();

  function readTime() {
    try {
      const value = now();

      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value < lastTime
      ) {
        return null;
      }

      lastTime = value;
      return value;
    } catch {
      return null;
    }
  }

  function retryAfter(window, time) {
    return Math.max(
      1,
      Math.ceil(
        (window.expiresAt - time) / 1000
      )
    );
  }

  function newWindow(time) {
    return {
      count: 0,
      expiresAt: time + limits.windowMs,
    };
  }

  function sweep(time) {
    for (const [key, window] of productWindows) {
      if (window.expiresAt <= time) {
        productWindows.delete(key);
      }
    }

    lastSweep = time;
  }

  function acquireRequest() {
    const time = readTime();

    if (time === null) {
      return denied("invalid_clock", 1, 503);
    }

    if (
      globalWindow === null ||
      globalWindow.expiresAt <= time
    ) {
      globalWindow = newWindow(time);
    }

    if (globalWindow.count >= limits.globalRequests) {
      return denied(
        "global_rate_limit",
        retryAfter(globalWindow, time)
      );
    }

    // Count attempts even if processing capacity is full.
    globalWindow.count++;

    if (
      activeRequests >=
      limits.maxConcurrentRequests
    ) {
      return denied("concurrency_limit", 1);
    }

    activeRequests++;

    let released = false;
    let eventChecked = false;

    function allowEvent({
      shop,
      shopifyProductId,
      eventType,
    } = {}) {
      if (released || eventChecked) {
        return denied("invalid_request_slot", 1, 400);
      }

      // Each request slot may authorize only one event.
      eventChecked = true;

      if (shop !== ALLOWED_SHOP) {
        return denied("invalid_shop", 1, 403);
      }

      if (
        typeof shopifyProductId !== "string" ||
        !PRODUCT_PATTERN.test(shopifyProductId)
      ) {
        return denied("invalid_product", 1, 400);
      }

      if (
        eventType !== TRACKING_EVENT_TYPES.PRODUCT_VIEW &&
        eventType !== TRACKING_EVENT_TYPES.OUTBOUND_CLICK
      ) {
        return denied("invalid_event_type", 1, 400);
      }

      const currentTime = readTime();

      if (currentTime === null) {
        return denied("invalid_clock", 1, 503);
      }

      if (
        lastSweep === null ||
        currentTime - lastSweep >= limits.windowMs
      ) {
        sweep(currentTime);
      }

      const key =
        shopifyProductId + ":" + eventType;

      let window = productWindows.get(key);

      if (
        window &&
        window.expiresAt <= currentTime
      ) {
        productWindows.delete(key);
        window = undefined;
      }

      if (!window) {
        if (
          productWindows.size >=
          limits.maxProductKeys
        ) {
          sweep(currentTime);
        }

        // Do not evict active limits under memory pressure.
        if (
          productWindows.size >=
          limits.maxProductKeys
        ) {
          return denied(
            "product_key_capacity",
            Math.ceil(limits.windowMs / 1000)
          );
        }

        window = newWindow(currentTime);
        productWindows.set(key, window);
      }

      const maximum =
        eventType === TRACKING_EVENT_TYPES.PRODUCT_VIEW
          ? limits.productViews
          : limits.outboundClicks;

      if (window.count >= maximum) {
        return denied(
          "product_rate_limit",
          retryAfter(window, currentTime)
        );
      }

      window.count++;

      return {
        allowed: true,
      };
    }

    function release() {
      if (released) {
        return false;
      }

      released = true;
      activeRequests--;

      return true;
    }

    return Object.freeze({
      allowed: true,
      allowEvent,
      release,
    });
  }

  function status() {
    return {
      activeRequests,
      productKeys: productWindows.size,
      globalRequests: globalWindow?.count ?? 0,
    };
  }

  return Object.freeze({
    acquireRequest,
    status,
  });
}
