import test from "node:test";
import assert from "node:assert/strict";

import {
  createTrackingPublicationService,
  TRACKING_PUBLICATION_CONFIG,
} from "../app/services/tracking-publication.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const publicationId = "gid://shopify/Publication/123";

function makeProduct(id = "789") {
  return {
    id: `marketplace-product-${id}`,
    customerId: "gid://shopify/Customer/456",
    shopifyProductId: `gid://shopify/Product/${id}`,
    status: "active",
    adminLocked: false,
    vendorStatusChangePending: false,
    updatedAt: new Date("2026-12-30T08:00:00Z"),
  };
}

function remoteProduct(product) {
  return {
    id: product.shopifyProductId,
    status: "ACTIVE",
    publishedOnPublication: true,
    marketplaceProductId: {
      value: product.id,
    },
    marketplaceCustomerId: {
      value: product.customerId,
    },
    externalUrl: {
      value: "https://example.com/products/test",
    },
  };
}

function setup() {
  const baseProduct = makeProduct();

  let product = { ...baseProduct };
  let remote = remoteProduct(product);
  let time = 100000;
  let calls = 0;
  let databaseCalls = 0;
  let failApi = false;
  let failDatabase = false;
  let graphqlErrors = false;
  let httpError = false;
  let customGraphql = null;

  const db = {
    marketplaceProduct: {
      async findUnique({ where }) {
        databaseCalls++;

        if (failDatabase) {
          throw new Error("Database unavailable");
        }

        return product?.shopifyProductId ===
          where.shopifyProductId
          ? { ...product }
          : null;
      },
    },
  };

  const admin = {
    async graphql(query, options) {
      calls++;

      assert.match(query, /publishedOnPublication/);

      assert.equal(
        options.variables.publicationId,
        publicationId
      );

      assert.ok(
        options.signal instanceof AbortSignal
      );

      assert.equal(options.tries, 1);

      if (customGraphql) {
        return customGraphql(query, options);
      }

      if (failApi) {
        throw new Error("API unavailable");
      }

      if (httpError) {
        return new Response(null, { status: 503 });
      }

      return Response.json(
        graphqlErrors
          ? { errors: [{ message: "GraphQL error" }] }
          : { data: { product: remote } }
      );
    },
  };

  const service = createTrackingPublicationService({
    db,
    now: () => time,
  });

  return {
    baseProduct,

    check: (overrides = {}) =>
      service.check({
        shop,
        admin,
        shopifyProductId: baseProduct.shopifyProductId,
        publicationId,
        ...overrides,
      }),

    setProduct: (value) => { product = value; },
    setRemote: (value) => { remote = value; },
    setApiFailure: () => { failApi = true; },
    setDatabaseFailure: () => { failDatabase = true; },
    setGraphqlErrors: () => { graphqlErrors = true; },
    setHttpError: () => { httpError = true; },
    setGraphql: (fn) => { customGraphql = fn; },

    advance: (ms) => { time += ms; },
    calls: () => calls,
    databaseCalls: () => databaseCalls,
  };
}

// =======================================================
// CONFIGURATION AND PRODUCT ELIGIBILITY
// =======================================================

test("Publication configuration correct", () => {
  assert.deepEqual(
    TRACKING_PUBLICATION_CONFIG,
    {
      positiveTtlMs: 60000,
      negativeTtlMs: 15000,
      maxCacheEntries: 2000,
      maxConcurrentChecks: 4,
      requestTimeoutMs: 8000,
    }
  );
});

test("Published product accepted", async () => {
  const t = setup();
  const result = await t.check();

  assert.equal(result.eligible, true);
  assert.equal(result.productId, t.baseProduct.id);
  assert.equal(result.customerId, t.baseProduct.customerId);
});

test("Foreign shop rejected before database access", async () => {
  const t = setup();

  assert.equal(
    (await t.check({
      shop: "foreign.myshopify.com",
    })).reason,
    "invalid_shop"
  );

  assert.equal(t.calls(), 0);
  assert.equal(t.databaseCalls(), 0);
});

test("Missing admin client rejected", async () => {
  const t = setup();

  assert.equal(
    (await t.check({ admin: null })).eligible,
    false
  );
});

test("Invalid product ID rejected", async () => {
  const t = setup();

  assert.equal(
    (await t.check({
      shopifyProductId: "789",
    })).eligible,
    false
  );

  assert.equal(t.databaseCalls(), 0);
});

test("Invalid publication ID rejected", async () => {
  const t = setup();

  assert.equal(
    (await t.check({
      publicationId: "invalid",
    })).eligible,
    false
  );

  assert.equal(t.databaseCalls(), 0);
});

test("Unknown product rejected", async () => {
  const t = setup();
  t.setProduct(null);

  assert.equal((await t.check()).eligible, false);
  assert.equal(t.calls(), 0);
});

for (const status of ["inactive", "draft", "deleted"]) {
  test(`Local status ${status} rejected`, async () => {
    const t = setup();

    t.setProduct({
      ...t.baseProduct,
      status,
    });

    assert.equal((await t.check()).eligible, false);
    assert.equal(t.calls(), 0);
  });
}

test("Admin locked product rejected", async () => {
  const t = setup();

  t.setProduct({
    ...t.baseProduct,
    adminLocked: true,
  });

  assert.equal((await t.check()).eligible, false);
  assert.equal(t.calls(), 0);
});

test("Pending status change rejected", async () => {
  const t = setup();

  t.setProduct({
    ...t.baseProduct,
    vendorStatusChangePending: true,
  });

  assert.equal((await t.check()).eligible, false);
  assert.equal(t.calls(), 0);
});

test("Invalid customer mapping rejected", async () => {
  const t = setup();

  t.setProduct({
    ...t.baseProduct,
    customerId: "invalid",
  });

  assert.equal((await t.check()).eligible, false);
});

test("Invalid product update timestamp rejected", async () => {
  const t = setup();

  t.setProduct({
    ...t.baseProduct,
    updatedAt: new Date("invalid"),
  });

  assert.equal((await t.check()).eligible, false);
  assert.equal(t.calls(), 0);
});

// =======================================================
// REMOTE PUBLICATION AND OWNERSHIP
// =======================================================

test("Remote missing product rejected", async () => {
  const t = setup();
  t.setRemote(null);

  assert.equal((await t.check()).eligible, false);
});

test("Remote product mismatch rejected", async () => {
  const t = setup();

  t.setRemote({
    ...remoteProduct(t.baseProduct),
    id: "gid://shopify/Product/999",
  });

  assert.equal((await t.check()).eligible, false);
});

test("Remote draft rejected", async () => {
  const t = setup();

  t.setRemote({
    ...remoteProduct(t.baseProduct),
    status: "DRAFT",
  });

  assert.equal((await t.check()).eligible, false);
});

test("Unpublished product rejected", async () => {
  const t = setup();

  t.setRemote({
    ...remoteProduct(t.baseProduct),
    publishedOnPublication: false,
  });

  assert.equal((await t.check()).eligible, false);
});

test("Missing publication confirmation rejected", async () => {
  const t = setup();

  t.setRemote({
    ...remoteProduct(t.baseProduct),
    publishedOnPublication: undefined,
  });

  assert.equal((await t.check()).eligible, false);
});

test("Marketplace product mismatch rejected", async () => {
  const t = setup();

  t.setRemote({
    ...remoteProduct(t.baseProduct),
    marketplaceProductId: { value: "other" },
  });

  assert.equal((await t.check()).eligible, false);
});

test("Marketplace customer mismatch rejected", async () => {
  const t = setup();

  t.setRemote({
    ...remoteProduct(t.baseProduct),
    marketplaceCustomerId: { value: "other" },
  });

  assert.equal((await t.check()).eligible, false);
});

test("Invalid external URLs rejected", async () => {
  for (const value of [
    "",
    "javascript:alert(1)",
    "ftp://example.com",
    "https://user:password@example.com",
    "https://",
    null,
    "https://example.com/" + "a".repeat(4096),
  ]) {
    const t = setup();

    t.setRemote({
      ...remoteProduct(t.baseProduct),
      externalUrl: { value },
    });

    assert.equal((await t.check()).eligible, false);
  }
});

// =======================================================
// ERROR HANDLING
// =======================================================

test("API failure rejected", async () => {
  const t = setup();
  t.setApiFailure();

  assert.equal((await t.check()).eligible, false);
});

test("GraphQL errors rejected", async () => {
  const t = setup();
  t.setGraphqlErrors();

  assert.equal((await t.check()).eligible, false);
});

test("HTTP errors rejected", async () => {
  const t = setup();
  t.setHttpError();

  assert.equal((await t.check()).eligible, false);
});

test("Database failure rejected", async () => {
  const t = setup();
  t.setDatabaseFailure();

  assert.equal((await t.check()).eligible, false);
  assert.equal(t.calls(), 0);
});

test("Invalid JSON response rejected", async () => {
  const t = setup();

  t.setGraphql(async () =>
    new Response("invalid-json")
  );

  assert.equal((await t.check()).eligible, false);
});

// =======================================================
// CACHE
// =======================================================

test("Positive cache reused", async () => {
  const t = setup();

  await t.check();
  await t.check();

  assert.equal(t.calls(), 1);
  assert.equal(t.databaseCalls(), 2);
});

test("Positive cache expires after 60 seconds", async () => {
  const t = setup();

  await t.check();
  t.advance(59999);
  await t.check();

  assert.equal(t.calls(), 1);

  t.advance(1);
  await t.check();

  assert.equal(t.calls(), 2);
});

test("Negative cache expires after 15 seconds", async () => {
  const t = setup();
  t.setRemote(null);

  await t.check();
  t.advance(14999);
  await t.check();

  assert.equal(t.calls(), 1);

  t.advance(1);
  await t.check();

  assert.equal(t.calls(), 2);
});

test("Local deactivation overrides positive cache", async () => {
  const t = setup();

  await t.check();

  t.setProduct({
    ...t.baseProduct,
    status: "inactive",
  });

  assert.equal((await t.check()).eligible, false);
  assert.equal(t.calls(), 1);
});

test("Product update invalidates cached mapping", async () => {
  const t = setup();

  await t.check();

  t.setProduct({
    ...t.baseProduct,
    updatedAt: new Date("2026-12-30T08:01:00Z"),
  });

  await t.check();

  assert.equal(t.calls(), 2);
});

test("Parallel checks for same product combined", async () => {
  const t = setup();

  const results = await Promise.all(
    Array.from({ length: 10 }, () => t.check())
  );

  assert.equal(
    results.every((result) => result.eligible),
    true
  );

  assert.equal(t.calls(), 1);
});

test("Returned result cannot modify cached result", async () => {
  const t = setup();

  const result = await t.check();
  result.customerId = "modified";

  assert.equal(
    (await t.check()).customerId,
    t.baseProduct.customerId
  );
});

test("Expired positive cache not used during API failure", async () => {
  const t = setup();

  assert.equal((await t.check()).eligible, true);

  t.advance(60000);
  t.setApiFailure();

  assert.equal((await t.check()).eligible, false);
});

// =======================================================
// RESOURCE LIMITS
// =======================================================

function multiProductFixture(graphql) {
  let calls = 0;

  const service = createTrackingPublicationService({
    now: () => 100000,

    db: {
      marketplaceProduct: {
        async findUnique({ where }) {
          return makeProduct(
            where.shopifyProductId.split("/").at(-1)
          );
        },
      },
    },
  });

  const admin = {
    async graphql(query, options) {
      calls++;

      const product = makeProduct(
        options.variables.id.split("/").at(-1)
      );

      if (graphql) {
        await graphql(product);
      }

      return Response.json({
        data: {
          product: remoteProduct(product),
        },
      });
    },
  };

  return {
    calls: () => calls,

    check: (id) =>
      service.check({
        shop,
        admin,
        publicationId,
        shopifyProductId:
          `gid://shopify/Product/${id}`,
      }),
  };
}

test("Cache limited to 2000 entries", async () => {
  const t = multiProductFixture();

  for (let id = 1; id <= 2001; id++) {
    assert.equal(
      (await t.check(id)).eligible,
      true
    );
  }

  assert.equal(t.calls(), 2001);

  await t.check(2001);
  assert.equal(t.calls(), 2001);

  await t.check(1);
  assert.equal(t.calls(), 2002);
});

test("Maximum four different parallel checks", {
  timeout: 5000,
}, async () => {
  let release;
  let entered = 0;
  let ready;

  const gate = new Promise((resolve) => {
    release = resolve;
  });

  const allEntered = new Promise((resolve) => {
    ready = resolve;
  });

  const t = multiProductFixture(async () => {
    entered++;

    if (entered === 4) {
      ready();
    }

    await gate;
  });

  const pending = [1, 2, 3, 4].map(
    (id) => t.check(id)
  );

  try {
    await allEntered;

    const fifth = await t.check(5);

    assert.equal(
      fifth.reason,
      "publication_check_busy"
    );

    assert.equal(t.calls(), 4);
  } finally {
    release();
    await Promise.all(pending);
  }

  assert.equal(
    (await t.check(5)).eligible,
    true
  );
});

// =======================================================
// GRAPHQL TIMEOUT
// =======================================================

test("AbortSignal passed to GraphQL client", async () => {
  const t = setup();

  t.setGraphql(async (query, options) => {
    assert.ok(
      options.signal instanceof AbortSignal
    );

    assert.equal(options.signal.aborted, false);
    assert.equal(options.tries, 1);

    return Response.json({
      data: {
        product: remoteProduct(t.baseProduct),
      },
    });
  });

  assert.equal((await t.check()).eligible, true);
});

test("Aborted GraphQL request denied", async () => {
  const t = setup();

  t.setGraphql(async () => {
    throw new DOMException(
      "Aborted",
      "AbortError"
    );
  });

  assert.equal((await t.check()).eligible, false);
});

test("Timeout signal actually fires", {
  timeout: 12000,
}, async () => {
  const t = setup();

  let aborted = false;

  t.setGraphql(async (query, { signal }) => {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        aborted = true;
        reject(signal.reason);
        return;
      }

      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(signal.reason);
        },
        { once: true }
      );
    });
  });

  const keepAlive = setInterval(() => {}, 1000);

  try {
    const result = await t.check();

    assert.equal(aborted, true);
    assert.equal(result.eligible, false);
  } finally {
    clearInterval(keepAlive);
  }
});
