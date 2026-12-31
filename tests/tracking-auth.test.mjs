import test from "node:test";
import assert from "node:assert/strict";

import {
  createTrackingAuthService,
  TRACKING_AUTH_CONFIG,
} from "../app/services/tracking-auth.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const now = Date.parse("2026-12-30T10:00:00Z");
const timestamp = Math.floor(now / 1000);

function request(overrides = {}, method = "POST") {
  const url = new URL(
    "https://example.com/api/marktblatt/tracking"
  );

  const params = {
    shop,
    signature: "a".repeat(64),
    timestamp: String(timestamp),
    path_prefix: "/apps/marktblatt",
    logged_in_customer_id: "",
    ...overrides,
  };

  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) {
      url.searchParams.set(key, value);
    }
  }

  return new Request(url, { method });
}

function setup() {
  let calls = 0;
  let time = now;
  let failure = null;
  let afterAuthentication = null;

  const admin = {
    async graphql() {
      throw new Error(
        "GraphQL must not be called by authentication"
      );
    },
  };

  let context = {
    session: {
      shop,
      isOnline: false,
      accessToken: "simulated-token",
    },
    admin,
  };

  const service = createTrackingAuthService({
    now: () => time,

    async authenticateProxy(req) {
      calls++;

      assert.ok(req instanceof Request);

      if (failure) {
        throw failure;
      }

      if (afterAuthentication) {
        afterAuthentication();
      }

      return context;
    },
  });

  return {
    authenticate: (req = request()) =>
      service.authenticate(req),

    admin,
    calls: () => calls,

    setContext(value) {
      context = value;
    },

    setTime(value) {
      time = value;
    },

    setFailure(value) {
      failure = value;
    },

    setAfterAuthentication(fn) {
      afterAuthentication = fn;
    },
  };
}

async function expectDenied(
  t,
  req,
  status,
  reason,
  expectedCalls
) {
  const result = await t.authenticate(req);

  assert.equal(result.authenticated, false);
  assert.equal(result.status, status);
  assert.equal(result.reason, reason);

  assert.equal(
    Object.hasOwn(result, "admin"),
    false
  );

  if (expectedCalls !== undefined) {
    assert.equal(t.calls(), expectedCalls);
  }
}

// =======================================================
// CONFIGURATION
// =======================================================

test("Authentication configuration correct", () => {
  assert.deepEqual(
    TRACKING_AUTH_CONFIG,
    {
      shop,
      pathPrefix: "/apps/marktblatt",
      maxTimestampAgeSeconds: 300,
      maxFutureSeconds: 30,
      maxUrlLength: 4096,
    }
  );
});

test("Missing proxy authenticator rejected", () => {
  assert.throws(
    () => createTrackingAuthService(),
    TypeError
  );
});

// =======================================================
// REQUEST VALIDATION
// =======================================================

test("Invalid request rejected", async () => {
  const t = setup();

  await expectDenied(
    t, null, 400, "invalid_request", 0
  );
});

test("Non POST methods rejected", async () => {
  for (const method of [
    "GET", "HEAD", "PUT",
    "PATCH", "DELETE", "OPTIONS",
  ]) {
    const t = setup();

    await expectDenied(
      t,
      request({}, method),
      405,
      "method_not_allowed",
      0
    );
  }
});

test("Oversized URL rejected", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({ extra: "x".repeat(4096) }),
    414,
    "url_too_long",
    0
  );
});

test("Foreign shop rejected before authentication", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({ shop: "foreign.myshopify.com" }),
    403,
    "invalid_shop",
    0
  );
});

test("Missing shop rejected", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({ shop: null }),
    403,
    "invalid_shop",
    0
  );
});

test("Missing signature rejected", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({ signature: null }),
    401,
    "invalid_signature",
    0
  );
});

test("Invalid signature formats rejected", async () => {
  for (const signature of [
    "",
    "a".repeat(63),
    "a".repeat(65),
    "z".repeat(64),
  ]) {
    const t = setup();

    await expectDenied(
      t,
      request({ signature }),
      401,
      "invalid_signature",
      0
    );
  }
});

test("Duplicate query parameters rejected", async () => {
  for (const key of [
    "shop",
    "signature",
    "timestamp",
    "path_prefix",
    "logged_in_customer_id",
    "extra",
  ]) {
    const t = setup();
    const url = new URL(request().url);

    if (!url.searchParams.has(key)) {
      url.searchParams.append(key, "first");
    }

    url.searchParams.append(key, "duplicate");

    await expectDenied(
      t,
      new Request(url, { method: "POST" }),
      400,
      "duplicate_parameter",
      0
    );
  }
});

test("Wrong proxy prefix rejected", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({ path_prefix: "/apps/other" }),
    403,
    "invalid_proxy_prefix",
    0
  );
});

test("Missing proxy prefix rejected", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({ path_prefix: null }),
    403,
    "invalid_proxy_prefix",
    0
  );
});

// =======================================================
// TIMESTAMP VALIDATION
// =======================================================

test("Missing timestamp rejected", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({ timestamp: null }),
    401,
    "invalid_timestamp",
    0
  );
});

test("Invalid timestamp formats rejected", async () => {
  for (const value of [
    "", "0", "-1", "1.5",
    "1e9", "abc", "012345",
    "9999999999999",
  ]) {
    const t = setup();

    await expectDenied(
      t,
      request({ timestamp: value }),
      401,
      "invalid_timestamp",
      0
    );
  }
});

test("Timestamp older than 300 seconds rejected", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({
      timestamp: String(timestamp - 301),
    }),
    401,
    "timestamp_out_of_range",
    0
  );
});

test("Exact 300 second boundary accepted", async () => {
  const t = setup();

  const result = await t.authenticate(
    request({
      timestamp: String(timestamp - 300),
    })
  );

  assert.equal(result.authenticated, true);
});

test("Timestamp over 30 seconds in future rejected", async () => {
  const t = setup();

  await expectDenied(
    t,
    request({
      timestamp: String(timestamp + 31),
    }),
    401,
    "timestamp_out_of_range",
    0
  );
});

test("Exact 30 second future boundary accepted", async () => {
  const t = setup();

  const result = await t.authenticate(
    request({
      timestamp: String(timestamp + 30),
    })
  );

  assert.equal(result.authenticated, true);
});

test("Invalid server clock rejected", async () => {
  const t = setup();

  t.setTime(NaN);

  await expectDenied(
    t,
    request(),
    401,
    "timestamp_out_of_range",
    0
  );
});

test("Timestamp checked again after authentication", async () => {
  const t = setup();

  t.setAfterAuthentication(() => {
    t.setTime(now + 301000);
  });

  await expectDenied(
    t,
    request(),
    401,
    "timestamp_out_of_range",
    1
  );
});

// =======================================================
// PROXY AUTHENTICATION AND SESSION
// =======================================================

test("Valid proxy context accepted", async () => {
  const t = setup();

  const result = await t.authenticate();

  assert.deepEqual(result, {
    authenticated: true,
    shop,
    admin: t.admin,
  });

  assert.equal(t.calls(), 1);
});

test("Anonymous visitor accepted", async () => {
  const t = setup();

  const result = await t.authenticate(
    request({ logged_in_customer_id: "" })
  );

  assert.equal(result.authenticated, true);
});

test("Visitor identity not returned", async () => {
  const t = setup();

  const result = await t.authenticate(
    request({
      logged_in_customer_id: "123456789",
    })
  );

  assert.equal(result.authenticated, true);

  assert.deepEqual(
    Object.keys(result).sort(),
    ["admin", "authenticated", "shop"]
  );
});

test("Signature rejected by delegated authenticator", async () => {
  const t = setup();

  t.setFailure(
    new Response(null, { status: 400 })
  );

  await expectDenied(
    t,
    request(),
    401,
    "proxy_authentication_failed",
    1
  );
});

test("Authentication service failure handled", async () => {
  const t = setup();

  t.setFailure(
    new Error("Simulated authentication failure")
  );

  await expectDenied(
    t,
    request(),
    503,
    "authentication_unavailable",
    1
  );
});

test("Missing offline session rejected", async () => {
  const t = setup();

  t.setContext({
    session: undefined,
    admin: undefined,
  });

  await expectDenied(
    t,
    request(),
    503,
    "session_unavailable",
    1
  );
});

test("Foreign session shop rejected", async () => {
  const t = setup();

  t.setContext({
    session: {
      shop: "foreign.myshopify.com",
      isOnline: false,
    },
    admin: t.admin,
  });

  await expectDenied(
    t,
    request(),
    403,
    "session_shop_mismatch",
    1
  );
});

test("Online session rejected", async () => {
  const t = setup();

  t.setContext({
    session: {
      shop,
      isOnline: true,
    },
    admin: t.admin,
  });

  await expectDenied(
    t,
    request(),
    403,
    "invalid_session_type",
    1
  );
});

test("Missing admin client rejected", async () => {
  const t = setup();

  t.setContext({
    session: {
      shop,
      isOnline: false,
    },
    admin: undefined,
  });

  await expectDenied(
    t,
    request(),
    503,
    "admin_unavailable",
    1
  );
});

test("Invalid admin client rejected", async () => {
  const t = setup();

  t.setContext({
    session: {
      shop,
      isOnline: false,
    },
    admin: {},
  });

  await expectDenied(
    t,
    request(),
    503,
    "admin_unavailable",
    1
  );
});
