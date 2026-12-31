import test from "node:test";
import assert from "node:assert/strict";

import {
  createTrackingApi,
} from "../app/services/tracking-api.server.js";

import {
  createTrackingRateLimiter,
} from "../app/services/tracking-rate-limit.server.js";

import {
  readTrackingRequest,
} from "../app/services/tracking-request.server.js";

const shop = "0yr6cb-b4.myshopify.com";

const publicationId =
  "gid://shopify/Publication/123";

const url =
  "https://example.com/api/marktblatt/tracking";

const payload = Object.freeze({
  eventId: "550e8400-e29b-41d4-a716-446655440000",
  productId: "789",
  eventType: "product_view",
});

function setup(config = {}) {
  const env = {
    NODE_ENV: "production",
    MARKTBLATT_TRACKING_ENABLED: "true",
    MARKTBLATT_SHOP: shop,
    MARKTBLATT_TRACKING_PUBLICATION_ID:
      publicationId,
  };

  const calls = [];
  const stored = [];

  const hooks = {
    auth: null,
    request: null,
    publication: null,
    storage: null,
  };

  const rateLimiter =
    createTrackingRateLimiter({ config });

  const admin = {
    async graphql() {
      throw new Error(
        "No real GraphQL calls allowed"
      );
    },
  };

  let authResult = {
    authenticated: true,
    shop,
    admin,
  };

  let publicationResult = {
    eligible: true,
    reason: "published",
    productId: "internal-product",
    customerId: "internal-customer",
    shopifyProductId:
      "gid://shopify/Product/789",
  };

  let storageResult = {
    accepted: true,
    counted: true,
    reason: "recorded",
  };

  async function runHook(name) {
    if (hooks[name]) {
      await hooks[name]();
    }
  }

  const dependencies = {
    env,
    rateLimiter,

    auth: {
      async authenticate() {
        calls.push("auth");
        await runHook("auth");
        return authResult;
      },
    },

    async readRequest(request) {
      calls.push("request");
      await runHook("request");
      return readTrackingRequest(request);
    },

    publication: {
      async check(input) {
        calls.push("publication");

        assert.equal(input.shop, shop);
        assert.equal(input.admin, admin);
        assert.equal(
          input.publicationId,
          publicationId
        );

        await runHook("publication");

        return publicationResult;
      },
    },

    storage: {
      async record(input) {
        calls.push("storage");

        assert.equal(input.shop, shop);

        assert.equal(
          input.publication,
          publicationResult
        );

        stored.push(
          structuredClone(input.payload)
        );

        await runHook("storage");

        return storageResult;
      },
    },
  };

  const api = createTrackingApi(dependencies);

  function send(body = payload, options = {}) {
    return api.handle(
      new Request(url, {
        method: "POST",
        body: JSON.stringify(body),
        ...options,
        headers: {
          "Content-Type": "application/json",
          ...options.headers,
        },
      })
    );
  }

  return {
    api,
    env,
    calls,
    stored,
    rateLimiter,
    dependencies,
    send,

    setAuth(value) {
      authResult = value;
    },

    setPublication(value) {
      publicationResult = value;
    },

    setStorage(value) {
      storageResult = value;
    },

    hook(name, fn) {
      hooks[name] = fn;
    },
  };
}

async function expectResponse(
  response,
  status,
  error
) {
  assert.equal(response.status, status);

  assert.equal(
    response.headers.get("Cache-Control"),
    "no-store"
  );

  assert.equal(
    response.headers.get(
      "X-Content-Type-Options"
    ),
    "nosniff"
  );

  assert.equal(
    response.headers.has(
      "Access-Control-Allow-Origin"
    ),
    false
  );

  assert.deepEqual(
    await response.json(),
    status === 200
      ? { success: true }
      : { success: false, error }
  );
}

function assertReleased(t) {
  assert.equal(
    t.rateLimiter.status().activeRequests,
    0
  );
}

// =======================================================
// CONFIGURATION
// =======================================================

test("Missing API dependencies rejected", () => {
  assert.throws(
    () => createTrackingApi(),
    TypeError
  );
});

test("Invalid API dependencies rejected", () => {
  const t = setup();

  for (const key of [
    "auth",
    "readRequest",
    "rateLimiter",
    "publication",
    "storage",
    "env",
  ]) {
    assert.throws(
      () => createTrackingApi({
        ...t.dependencies,
        [key]: null,
      }),
      TypeError
    );
  }
});

test("Tracking disabled by default", async () => {
  const t = setup();

  delete t.env.MARKTBLATT_TRACKING_ENABLED;

  await expectResponse(
    await t.send(),
    503,
    "temporarily_unavailable"
  );

  assert.deepEqual(t.calls, []);
  assert.equal(
    t.rateLimiter.status().globalRequests,
    0
  );
});

test("Only exact true flag enables tracking", async () => {
  for (const value of [
    "false", "TRUE", "1", "",
  ]) {
    const t = setup();

    t.env.MARKTBLATT_TRACKING_ENABLED =
      value;

    assert.equal(
      (await t.send()).status,
      503
    );

    assert.deepEqual(t.calls, []);
  }
});

test("Development environment rejected", async () => {
  const t = setup();

  t.env.NODE_ENV = "development";

  assert.equal((await t.send()).status, 503);
  assert.deepEqual(t.calls, []);
});

test("Foreign configured shop rejected", async () => {
  const t = setup();

  t.env.MARKTBLATT_SHOP =
    "foreign.myshopify.com";

  assert.equal((await t.send()).status, 503);
  assert.deepEqual(t.calls, []);
});

test("Missing configured shop rejected", async () => {
  const t = setup();

  delete t.env.MARKTBLATT_SHOP;

  assert.equal((await t.send()).status, 503);
  assert.deepEqual(t.calls, []);
});

test("Missing publication configuration rejected", async () => {
  const t = setup();

  delete t.env.MARKTBLATT_TRACKING_PUBLICATION_ID;

  assert.equal((await t.send()).status, 503);
  assert.deepEqual(t.calls, []);
});

test("Invalid publication configuration rejected", async () => {
  for (const value of [
    "",
    "123",
    "gid://shopify/Product/123",
    "gid://shopify/Publication/0",
    "gid://shopify/Publication/001",
  ]) {
    const t = setup();

    t.env.MARKTBLATT_TRACKING_PUBLICATION_ID =
      value;

    assert.equal(
      (await t.send()).status,
      503
    );

    assert.deepEqual(t.calls, []);
  }
});

// =======================================================
// HTTP METHODS AND AUTHENTICATION
// =======================================================

test("Invalid request rejected", async () => {
  const t = setup();

  await expectResponse(
    await t.api.handle(null),
    400,
    "invalid_request"
  );

  assert.deepEqual(t.calls, []);
});

test("Non POST methods rejected", async () => {
  const t = setup();

  for (const method of [
    "GET", "HEAD", "PUT",
    "PATCH", "DELETE", "OPTIONS",
  ]) {
    const response = await t.api.handle(
      new Request(url, { method })
    );

    assert.equal(response.status, 405);
    assert.equal(
      response.headers.get("Allow"),
      "POST"
    );
  }

  assert.deepEqual(t.calls, []);
});

test("Loader response allows POST only", async () => {
  const t = setup();

  const response =
    t.api.methodNotAllowed();

  assert.equal(
    response.headers.get("Allow"),
    "POST"
  );

  await expectResponse(
    response,
    405,
    "method_not_allowed"
  );
});

test("Authentication failure prevents further processing", async () => {
  const t = setup();

  t.setAuth({
    authenticated: false,
    status: 401,
  });

  await expectResponse(
    await t.send(),
    401,
    "authentication_failed"
  );

  assert.deepEqual(t.calls, ["auth"]);
  assertReleased(t);
});

test("Foreign authenticated shop rejected", async () => {
  const t = setup();

  t.setAuth({
    authenticated: true,
    shop: "foreign.myshopify.com",
  });

  await expectResponse(
    await t.send(),
    403,
    "not_allowed"
  );

  assert.deepEqual(t.calls, ["auth"]);
  assertReleased(t);
});

test("Authentication status codes mapped safely", async () => {
  for (const status of [
    400, 401, 403, 414, 503,
  ]) {
    const t = setup();

    t.setAuth({
      authenticated: false,
      status,
      reason: "PRIVATE_AUTH_DETAILS",
    });

    const response = await t.send();

    assert.equal(response.status, status);

    assert.equal(
      (await response.text())
        .includes("PRIVATE_AUTH_DETAILS"),
      false
    );

    assert.deepEqual(t.calls, ["auth"]);
    assertReleased(t);
  }
});

test("Unknown authentication status fails closed", async () => {
  const t = setup();

  t.setAuth({
    authenticated: false,
    status: 200,
  });

  assert.equal((await t.send()).status, 503);
  assertReleased(t);
});

// =======================================================
// REQUEST VALIDATION
// =======================================================

test("Invalid payload prevents publication check", async () => {
  const t = setup();

  await expectResponse(
    await t.send({
      ...payload,
      customerId: "forged",
    }),
    400,
    "invalid_request"
  );

  assert.deepEqual(
    t.calls,
    ["auth", "request"]
  );

  assertReleased(t);
});

test("Unsupported content type returns 415", async () => {
  const t = setup();

  await expectResponse(
    await t.send(payload, {
      headers: {
        "Content-Type": "text/plain",
      },
    }),
    415,
    "unsupported_media_type"
  );

  assert.equal(
    t.calls.includes("publication"),
    false
  );

  assertReleased(t);
});

test("Oversized body returns 413", async () => {
  const t = setup();

  await expectResponse(
    await t.send({
      ...payload,
      extra: "x".repeat(1024),
    }),
    413,
    "request_too_large"
  );

  assert.equal(
    t.calls.includes("storage"),
    false
  );

  assertReleased(t);
});

test("Request timeout returns 408", {
  timeout: 6000,
}, async () => {
  const t = setup();

  const stream = new ReadableStream({});

  const response = await t.api.handle(
    new Request(url, {
      method: "POST",
      body: stream,
      duplex: "half",
      headers: {
        "Content-Type": "application/json",
      },
    })
  );

  await expectResponse(
    response,
    408,
    "request_timeout"
  );

  assert.deepEqual(
    t.calls,
    ["auth", "request"]
  );

  assertReleased(t);
});

// =======================================================
// RESOURCE LIMITS
// =======================================================

test("Global rate limit prevents authentication", async () => {
  const t = setup({
    globalRequests: 1,
  });

  assert.equal((await t.send()).status, 200);

  const response = await t.send();

  assert.equal(response.status, 429);

  assert.ok(
    Number(response.headers.get("Retry-After")) > 0
  );

  assert.equal(
    t.calls.filter(
      (name) => name === "auth"
    ).length,
    1
  );

  assertReleased(t);
});

test("Concurrency limit prevents authentication", async () => {
  const t = setup();

  const slots = Array.from(
    { length: 8 },
    () => t.rateLimiter.acquireRequest()
  );

  try {
    assert.ok(
      slots.every((slot) => slot.allowed)
    );

    const response = await t.send();

    assert.equal(response.status, 429);
    assert.equal(
      response.headers.get("Retry-After"),
      "1"
    );

    assert.deepEqual(t.calls, []);
  } finally {
    slots.forEach((slot) => slot.release());
  }

  assertReleased(t);
});

test("Product view limit prevents further publication checks", async () => {
  const t = setup({ productViews: 1 });

  assert.equal((await t.send()).status, 200);
  assert.equal((await t.send()).status, 429);

  assert.equal(
    t.calls.filter(
      (name) => name === "publication"
    ).length,
    1
  );

  assertReleased(t);
});

test("Outbound click limit enforced independently", async () => {
  const t = setup({
    productViews: 1,
    outboundClicks: 1,
  });

  const click = {
    ...payload,
    eventType: "outbound_click",
  };

  assert.equal((await t.send()).status, 200);
  assert.equal((await t.send(click)).status, 200);
  assert.equal((await t.send(click)).status, 429);

  assertReleased(t);
});

// =======================================================
// PUBLICATION AND STORAGE
// =======================================================

test("Eligible event processed successfully", async () => {
  const t = setup();

  await expectResponse(
    await t.send(),
    200
  );

  assert.deepEqual(t.calls, [
    "auth",
    "request",
    "publication",
    "storage",
  ]);

  assert.deepEqual(t.stored, [payload]);
  assertReleased(t);
});

test("Outbound click processed successfully", async () => {
  const t = setup();

  const click = {
    ...payload,
    eventType: "outbound_click",
  };

  await expectResponse(
    await t.send(click),
    200
  );

  assert.deepEqual(t.stored, [click]);
  assertReleased(t);
});

test("Duplicate event returns generic success", async () => {
  const t = setup();

  t.setStorage({
    accepted: true,
    counted: false,
    reason: "duplicate_event",
  });

  await expectResponse(
    await t.send(),
    200
  );

  assertReleased(t);
});

test("Ineligible publication reasons return 403", async () => {
  for (const reason of [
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
  ]) {
    const t = setup();

    t.setPublication({
      eligible: false,
      reason,
    });

    await expectResponse(
      await t.send(),
      403,
      "not_allowed"
    );

    assert.equal(
      t.calls.includes("storage"),
      false
    );

    assertReleased(t);
  }
});

test("Publication infrastructure failures return 503", async () => {
  for (const reason of [
    "publication_api_error",
    "publication_api_timeout",
    "database_error",
    "missing_admin_client",
    "invalid_publication_id",
    "unknown_failure",
  ]) {
    const t = setup();

    t.setPublication({
      eligible: false,
      reason,
    });

    await expectResponse(
      await t.send(),
      503,
      "temporarily_unavailable"
    );

    assert.equal(
      t.calls.includes("storage"),
      false
    );

    assertReleased(t);
  }
});

test("Busy publication check returns 429", async () => {
  const t = setup();

  t.setPublication({
    eligible: false,
    reason: "publication_check_busy",
  });

  const response = await t.send();

  assert.equal(
    response.headers.get("Retry-After"),
    "1"
  );

  await expectResponse(
    response,
    429,
    "rate_limited"
  );

  assertReleased(t);
});

test("Product becoming ineligible returns 403", async () => {
  const t = setup();

  t.setStorage({
    accepted: false,
    counted: false,
    reason: "product_ineligible",
  });

  await expectResponse(
    await t.send(),
    403,
    "not_allowed"
  );

  assertReleased(t);
});

test("Storage infrastructure failures return 503", async () => {
  for (const reason of [
    "storage_error",
    "transaction_conflict",
    "invalid_publication",
    "unknown_failure",
  ]) {
    const t = setup();

    t.setStorage({
      accepted: false,
      counted: false,
      reason,
    });

    await expectResponse(
      await t.send(),
      503,
      "temporarily_unavailable"
    );

    assertReleased(t);
  }
});

test("Inconsistent storage success rejected", async () => {
  for (const result of [
    {
      accepted: true,
      counted: false,
      reason: "recorded",
    },
    {
      accepted: true,
      counted: true,
      reason: "duplicate_event",
    },
    {
      accepted: false,
      counted: true,
      reason: "recorded",
    },
    {
      accepted: true,
      counted: true,
      reason: "unknown",
    },
  ]) {
    const t = setup();

    t.setStorage(result);

    assert.equal(
      (await t.send()).status,
      503
    );

    assertReleased(t);
  }
});

// =======================================================
// CONFIGURATION CHANGES DURING PROCESSING
// =======================================================

test("Disabled during authentication prevents body processing", async () => {
  const t = setup();

  t.hook("auth", () => {
    t.env.MARKTBLATT_TRACKING_ENABLED =
      "false";
  });

  assert.equal((await t.send()).status, 503);
  assert.deepEqual(t.calls, ["auth"]);
  assertReleased(t);
});

test("Disabled during body processing prevents publication check", async () => {
  const t = setup();

  t.hook("request", () => {
    t.env.MARKTBLATT_TRACKING_ENABLED =
      "false";
  });

  assert.equal((await t.send()).status, 503);

  assert.equal(
    t.calls.includes("publication"),
    false
  );

  assertReleased(t);
});

test("Disabled during publication prevents storage", async () => {
  const t = setup();

  t.hook("publication", () => {
    t.env.MARKTBLATT_TRACKING_ENABLED =
      "false";
  });

  assert.equal((await t.send()).status, 503);

  assert.equal(
    t.calls.includes("storage"),
    false
  );

  assertReleased(t);
});

test("Publication configuration change prevents storage", async () => {
  const t = setup();

  t.hook("publication", () => {
    t.env.MARKTBLATT_TRACKING_PUBLICATION_ID =
      "gid://shopify/Publication/999";
  });

  assert.equal((await t.send()).status, 503);

  assert.equal(
    t.calls.includes("storage"),
    false
  );

  assertReleased(t);
});

test("Shop configuration change prevents storage", async () => {
  const t = setup();

  t.hook("publication", () => {
    t.env.MARKTBLATT_SHOP =
      "foreign.myshopify.com";
  });

  assert.equal((await t.send()).status, 503);

  assert.equal(
    t.calls.includes("storage"),
    false
  );

  assertReleased(t);
});

// =======================================================
// ABORTS AND ERROR HANDLING
// =======================================================

test("Aborted request during publication prevents storage", async () => {
  const t = setup();

  const controller =
    new AbortController();

  t.hook("publication", () => {
    controller.abort();
  });

  const response = await t.send(payload, {
    signal: controller.signal,
  });

  assert.equal(response.status, 503);

  assert.equal(
    t.calls.includes("storage"),
    false
  );

  assertReleased(t);
});

test("Already aborted request never reaches storage", async () => {
  const t = setup();

  const controller =
    new AbortController();

  controller.abort();

  const response = await t.send(payload, {
    signal: controller.signal,
  });

  assert.equal(response.status, 400);

  assert.equal(
    t.calls.includes("storage"),
    false
  );

  assertReleased(t);
});

test("Exceptions at every processing stage release capacity", async () => {
  for (const stage of [
    "auth",
    "request",
    "publication",
    "storage",
  ]) {
    const t = setup();

    t.hook(stage, () => {
      throw new Error(
        "PRIVATE_INTERNAL_ERROR"
      );
    });

    await expectResponse(
      await t.send(),
      503,
      "temporarily_unavailable"
    );

    assertReleased(t);
  }
});

test("Malformed service responses fail closed", async () => {
  for (const setter of [
    "setAuth",
    "setPublication",
    "setStorage",
  ]) {
    const t = setup();

    t[setter](null);

    await expectResponse(
      await t.send(),
      503,
      "temporarily_unavailable"
    );

    assertReleased(t);
  }
});

test("Capacity reusable after failed request", async () => {
  const t = setup({
    maxConcurrentRequests: 1,
  });

  t.hook("auth", () => {
    throw new Error("Temporary failure");
  });

  assert.equal((await t.send()).status, 503);
  assertReleased(t);

  t.hook("auth", null);

  assert.equal((await t.send()).status, 200);
  assertReleased(t);
});

test("Concurrent processing holds slot until completion", {
  timeout: 5000,
}, async () => {
  const t = setup({
    maxConcurrentRequests: 1,
  });

  let release;
  let entered;

  const gate = new Promise((resolve) => {
    release = resolve;
  });

  const ready = new Promise((resolve) => {
    entered = resolve;
  });

  t.hook("storage", async () => {
    entered();
    await gate;
  });

  const pending = t.send();

  try {
    await ready;

    assert.equal(
      t.rateLimiter.status().activeRequests,
      1
    );

    assert.equal(
      (await t.send()).status,
      429
    );
  } finally {
    release();
    assert.equal(
      (await pending).status,
      200
    );
  }

  assertReleased(t);
});

test("Successful response exposes no internal information", async () => {
  const t = setup();

  t.setStorage({
    accepted: true,
    counted: true,
    reason: "recorded",
    customerId: "PRIVATE_CUSTOMER",
    accessToken: "PRIVATE_TOKEN",
    productId: "PRIVATE_PRODUCT",
  });

  await expectResponse(
    await t.send(),
    200
  );

  assertReleased(t);
});
