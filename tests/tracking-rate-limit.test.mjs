import test from "node:test";
import assert from "node:assert/strict";

import {
  createTrackingRateLimiter,
  TRACKING_RATE_LIMIT_CONFIG,
} from "../app/services/tracking-rate-limit.server.js";

const shop = "0yr6cb-b4.myshopify.com";

const validEvent = Object.freeze({
  shop,
  shopifyProductId: "gid://shopify/Product/789",
  eventType: "product_view",
});

function setup(config = {}) {
  let time = 100000;

  const limiter = createTrackingRateLimiter({
    config,
    now: () => time,
  });

  function event(overrides = {}) {
    const slot = limiter.acquireRequest();

    if (!slot.allowed) {
      return slot;
    }

    try {
      return slot.allowEvent({
        ...validEvent,
        ...overrides,
      });
    } finally {
      slot.release();
    }
  }

  return {
    limiter,
    event,
    acquire: () => limiter.acquireRequest(),
    status: () => limiter.status(),

    advance(ms) {
      time += ms;
    },

    setTime(value) {
      time = value;
    },
  };
}

test("Rate limit configuration correct", () => {
  assert.deepEqual(
    TRACKING_RATE_LIMIT_CONFIG,
    {
      windowMs: 60000,
      globalRequests: 600,
      maxConcurrentRequests: 8,
      productViews: 120,
      outboundClicks: 60,
      maxProductKeys: 5000,
    }
  );
});

test("Invalid configuration rejected", () => {
  for (const value of [
    0, -1, 1.5, NaN, Infinity, "600",
  ]) {
    assert.throws(
      () => setup({ globalRequests: value }),
      TypeError
    );
  }
});

test("Unknown configuration rejected", () => {
  assert.throws(
    () => setup({ unknownSetting: 1 }),
    TypeError
  );
});

test("First request accepted", () => {
  const t = setup();
  const slot = t.acquire();

  assert.equal(slot.allowed, true);
  assert.equal(t.status().activeRequests, 1);

  slot.release();
});

test("Global request limit enforced", () => {
  const t = setup();

  for (let i = 0; i < 600; i++) {
    const slot = t.acquire();

    assert.equal(slot.allowed, true);
    slot.release();
  }

  const result = t.acquire();

  assert.equal(result.allowed, false);
  assert.equal(result.status, 429);
  assert.equal(result.reason, "global_rate_limit");
  assert.equal(result.retryAfterSeconds, 60);
});

test("Global window resets after 60 seconds", () => {
  const t = setup({ globalRequests: 1 });

  t.acquire().release();

  t.advance(59999);

  assert.equal(t.acquire().allowed, false);

  t.advance(1);

  const slot = t.acquire();

  assert.equal(slot.allowed, true);
  slot.release();
});

test("Retry After uses remaining window", () => {
  const t = setup({ globalRequests: 1 });

  t.acquire().release();
  t.advance(45500);

  assert.equal(
    t.acquire().retryAfterSeconds,
    15
  );
});

test("Maximum eight concurrent requests", () => {
  const t = setup();

  const slots = Array.from(
    { length: 8 },
    () => t.acquire()
  );

  try {
    assert.ok(
      slots.every((slot) => slot.allowed)
    );

    assert.equal(t.status().activeRequests, 8);

    const ninth = t.acquire();

    assert.equal(ninth.allowed, false);
    assert.equal(ninth.reason, "concurrency_limit");
  } finally {
    slots.forEach((slot) => slot.release());
  }
});

test("Busy attempts count toward global limit", () => {
  const t = setup({
    globalRequests: 2,
    maxConcurrentRequests: 1,
  });

  const first = t.acquire();

  try {
    assert.equal(
      t.acquire().reason,
      "concurrency_limit"
    );

    assert.equal(
      t.acquire().reason,
      "global_rate_limit"
    );
  } finally {
    first.release();
  }
});

test("Released capacity can be reused", () => {
  const t = setup({ maxConcurrentRequests: 1 });

  t.acquire().release();

  const next = t.acquire();

  assert.equal(next.allowed, true);
  next.release();
});

test("Release is idempotent", () => {
  const t = setup();
  const slot = t.acquire();

  assert.equal(slot.release(), true);
  assert.equal(slot.release(), false);
  assert.equal(t.status().activeRequests, 0);
});

test("Window reset does not release active requests", () => {
  const t = setup({ maxConcurrentRequests: 1 });
  const slot = t.acquire();

  try {
    t.advance(60000);

    assert.equal(
      t.acquire().reason,
      "concurrency_limit"
    );
  } finally {
    slot.release();
  }
});

test("Valid product event accepted", () => {
  const t = setup();

  assert.equal(t.event().allowed, true);
  assert.equal(t.status().productKeys, 1);
});

test("Foreign shop rejected", () => {
  const t = setup();

  const result = t.event({
    shop: "foreign.myshopify.com",
  });

  assert.equal(result.allowed, false);
  assert.equal(result.status, 403);
  assert.equal(t.status().productKeys, 0);
});

test("Invalid product identifiers rejected", () => {
  const t = setup();

  for (const shopifyProductId of [
    null,
    789,
    "789",
    "gid://shopify/Product/0",
    "gid://shopify/Product/001",
    "gid://shopify/Customer/789",
    "gid://shopify/Product/123456789012345678901",
  ]) {
    assert.equal(
      t.event({ shopifyProductId }).allowed,
      false
    );
  }

  assert.equal(t.status().productKeys, 0);
});

test("Invalid event type rejected", () => {
  const t = setup();

  assert.equal(
    t.event({ eventType: "purchase" }).reason,
    "invalid_event_type"
  );

  assert.equal(t.status().productKeys, 0);
});

test("Product view limit enforced", () => {
  const t = setup();

  for (let i = 0; i < 120; i++) {
    assert.equal(t.event().allowed, true);
  }

  const result = t.event();

  assert.equal(result.allowed, false);
  assert.equal(result.reason, "product_rate_limit");
  assert.equal(result.retryAfterSeconds, 60);
});

test("Outbound click limit enforced", () => {
  const t = setup();

  for (let i = 0; i < 60; i++) {
    assert.equal(
      t.event({ eventType: "outbound_click" }).allowed,
      true
    );
  }

  assert.equal(
    t.event({ eventType: "outbound_click" }).reason,
    "product_rate_limit"
  );
});

test("View and click limits independent", () => {
  const t = setup({
    productViews: 1,
    outboundClicks: 1,
  });

  assert.equal(t.event().allowed, true);
  assert.equal(t.event().allowed, false);

  assert.equal(
    t.event({ eventType: "outbound_click" }).allowed,
    true
  );
});

test("Different products have separate limits", () => {
  const t = setup({ productViews: 1 });

  assert.equal(t.event().allowed, true);
  assert.equal(t.event().allowed, false);

  assert.equal(
    t.event({
      shopifyProductId: "gid://shopify/Product/790",
    }).allowed,
    true
  );
});

test("Product window resets at exact expiry", () => {
  const t = setup({ productViews: 1 });

  t.event();
  t.advance(59999);

  assert.equal(t.event().allowed, false);

  t.advance(1);

  assert.equal(t.event().allowed, true);
});

test("Only one event authorized per request slot", () => {
  const t = setup();
  const slot = t.acquire();

  try {
    assert.equal(
      slot.allowEvent(validEvent).allowed,
      true
    );

    assert.equal(
      slot.allowEvent(validEvent).reason,
      "invalid_request_slot"
    );
  } finally {
    slot.release();
  }
});

test("Released slot cannot authorize events", () => {
  const t = setup();
  const slot = t.acquire();

  slot.release();

  assert.equal(
    slot.allowEvent(validEvent).reason,
    "invalid_request_slot"
  );

  assert.equal(t.status().productKeys, 0);
});

test("Invalid event consumes request authorization", () => {
  const t = setup();
  const slot = t.acquire();

  try {
    assert.equal(
      slot.allowEvent({
        ...validEvent,
        eventType: "invalid",
      }).allowed,
      false
    );

    assert.equal(
      slot.allowEvent(validEvent).allowed,
      false
    );
  } finally {
    slot.release();
  }
});

test("Product key capacity enforced", () => {
  const t = setup({
    maxProductKeys: 2,
  });

  t.event();

  t.event({
    shopifyProductId: "gid://shopify/Product/790",
  });

  const result = t.event({
    shopifyProductId: "gid://shopify/Product/791",
  });

  assert.equal(result.reason, "product_key_capacity");
  assert.equal(t.status().productKeys, 2);
});

test("Active limits not evicted under capacity pressure", () => {
  const t = setup({
    maxProductKeys: 1,
    productViews: 1,
  });

  t.event();

  t.event({
    shopifyProductId: "gid://shopify/Product/790",
  });

  assert.equal(
    t.event().reason,
    "product_rate_limit"
  );
});

test("Expired product keys reclaimed", () => {
  const t = setup({ maxProductKeys: 1 });

  t.event();
  t.advance(60000);

  assert.equal(
    t.event({
      shopifyProductId: "gid://shopify/Product/790",
    }).allowed,
    true
  );

  assert.equal(t.status().productKeys, 1);
});

test("Invalid clock fails closed", () => {
  const t = setup();

  t.setTime(NaN);

  const result = t.acquire();

  assert.equal(result.allowed, false);
  assert.equal(result.status, 503);
  assert.equal(t.status().activeRequests, 0);
});

test("Backward clock cannot reset limits", () => {
  const t = setup({ globalRequests: 1 });

  t.acquire().release();

  t.advance(-1);

  assert.equal(
    t.acquire().reason,
    "invalid_clock"
  );

  t.advance(1);

  assert.equal(
    t.acquire().reason,
    "global_rate_limit"
  );
});

test("Invalid clock during event authorization rejected", () => {
  const t = setup();
  const slot = t.acquire();

  try {
    t.setTime(NaN);

    assert.equal(
      slot.allowEvent(validEvent).status,
      503
    );
  } finally {
    slot.release();
  }

  assert.equal(t.status().activeRequests, 0);
});

test("Capacity released after processing exception", async () => {
  const t = setup({ maxConcurrentRequests: 1 });

  async function process() {
    const slot = t.acquire();

    try {
      throw new Error("Simulated processing failure");
    } finally {
      slot.release();
    }
  }

  await assert.rejects(process);

  assert.equal(t.status().activeRequests, 0);

  const next = t.acquire();

  assert.equal(next.allowed, true);
  next.release();
});

test("Default product key capacity is bounded", () => {
  const t = setup({
    globalRequests: 6000,
  });

  for (let id = 1; id <= 5000; id++) {
    assert.equal(
      t.event({
        shopifyProductId: `gid://shopify/Product/${id}`,
      }).allowed,
      true
    );
  }

  assert.equal(t.status().productKeys, 5000);

  const result = t.event({
    shopifyProductId: "gid://shopify/Product/5001",
  });

  assert.equal(result.allowed, false);
  assert.equal(result.reason, "product_key_capacity");
  assert.equal(t.status().productKeys, 5000);
});
