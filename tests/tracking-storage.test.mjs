import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  createTrackingStorageService,
  TRACKING_STORAGE_RETRY_CONFIG,
} from "../app/services/tracking-storage.server.js";

const shop = "0yr6cb-b4.myshopify.com";

const product = Object.freeze({
  id: "marketplace-test-product",
  customerId: "gid://shopify/Customer/456",
  shopifyProductId: "gid://shopify/Product/789",
  status: "active",
  adminLocked: false,
  vendorStatusChangePending: false,
});

const publication = Object.freeze({
  eligible: true,
  productId: product.id,
  customerId: product.customerId,
  shopifyProductId: product.shopifyProductId,
});

function event(eventType = "product_view") {
  return {
    eventId: randomUUID(),
    productId: "789",
    eventType,
  };
}

function databaseError(code) {
  const error = new Error("Simulated database error");
  error.code = code;
  return error;
}

function setup({
  failures = [],
  commitFailures = [],
  random = 0.5,
} = {}) {
  let localProduct = { ...product };
  let events = new Map();
  let statistics = new Map();

  let time = new Date("2026-12-30T08:00:00Z");
  let timeCalls = 0;
  let failWrite = false;
  let transactionCount = 0;

  const delays = [];
  const attemptedEvents = [];

  const db = {
    async $transaction(fn, options) {
      const index = transactionCount++;

      assert.equal(options.isolationLevel, "Serializable");
      assert.equal(options.maxWait, 2000);
      assert.equal(options.timeout, 5000);

      if (failures[index]) {
        throw databaseError(failures[index]);
      }

      const nextEvents = structuredClone(events);
      const nextStatistics = structuredClone(statistics);

      const tx = {
        marketplaceProduct: {
          async findUnique({ where }) {
            return localProduct?.shopifyProductId ===
              where.shopifyProductId
              ? { ...localProduct }
              : null;
          },
        },

        marketplaceTrackingEvent: {
          async createMany({ data, skipDuplicates }) {
            assert.equal(skipDuplicates, true);
            assert.equal(data.length, 1);

            const entry = data[0];

            attemptedEvents.push(structuredClone(entry));

            if (nextEvents.has(entry.eventId)) {
              return { count: 0 };
            }

            nextEvents.set(entry.eventId, entry);

            return { count: 1 };
          },
        },

        marketplaceProductStatistics: {
          async findUnique({ where }) {
            const { productId, date } =
              where.productId_date;

            const key =
              productId + ":" + date.toISOString();

            return nextStatistics.get(key) ?? null;
          },

          async upsert({ where, create, update }) {
            if (failWrite) {
              throw new Error("Simulated write failure");
            }

            const { productId, date } =
              where.productId_date;

            const key =
              productId + ":" + date.toISOString();

            const existing = nextStatistics.get(key);

            if (!existing) {
              nextStatistics.set(key, { ...create });
            } else {
              for (const [field, operation]
                of Object.entries(update)) {
                existing[field] += operation.increment;
              }
            }
          },
        },
      };

      const result = await fn(tx);

      // Simulate a conflict at commit time, after writes.
      // Neither temporary map is committed on failure.
      if (commitFailures[index]) {
        throw databaseError(commitFailures[index]);
      }

      events = nextEvents;
      statistics = nextStatistics;

      return result;
    },
  };

  const service = createTrackingStorageService({
    db,

    now() {
      timeCalls++;
      return new Date(time);
    },

    async sleep(ms) {
      delays.push(ms);
    },

    random: () => random,
  });

  return {
    record: (payload, overrides = {}) =>
      service.record({
        shop,
        payload,
        publication,
        ...overrides,
      }),

    events: () => [...events.values()],
    statistics: () => [...statistics.values()],
    transactionCount: () => transactionCount,
    timeCalls: () => timeCalls,

    delays,
    attemptedEvents,

    setProduct(value) {
      localProduct = value;
    },

    setTime(value) {
      time = new Date(value);
    },

    setWriteFailure(value) {
      failWrite = value;
    },

    setStatisticsOwner(value) {
      for (const row of statistics.values()) {
        row.customerId = value;
      }
    },
  };
}

// =======================================================
// STATISTICS AND DEDUPLICATION
// =======================================================

test("First product view recorded", async () => {
  const t = setup();
  const result = await t.record(event());

  assert.equal(result.accepted, true);
  assert.equal(result.counted, true);
  assert.equal(result.reason, "recorded");
  assert.equal(t.events().length, 1);
  assert.equal(t.statistics()[0].productViews, 1);
  assert.equal(t.statistics()[0].outboundClicks, 0);
});

test("First outbound click recorded", async () => {
  const t = setup();

  await t.record(event("outbound_click"));

  assert.equal(t.statistics()[0].productViews, 0);
  assert.equal(t.statistics()[0].outboundClicks, 1);
});

test("Existing daily counter incremented", async () => {
  const t = setup();

  await t.record(event());
  await t.record(event());

  assert.equal(t.statistics().length, 1);
  assert.equal(t.statistics()[0].productViews, 2);
});

test("Separate counters maintained", async () => {
  const t = setup();

  await t.record(event());
  await t.record(event("outbound_click"));
  await t.record(event("outbound_click"));

  assert.equal(t.statistics()[0].productViews, 1);
  assert.equal(t.statistics()[0].outboundClicks, 2);
});

test("Duplicate event not counted", async () => {
  const t = setup();
  const payload = event();

  await t.record(payload);

  const result = await t.record(payload);

  assert.equal(result.accepted, true);
  assert.equal(result.counted, false);
  assert.equal(result.reason, "duplicate_event");
  assert.equal(t.events().length, 1);
  assert.equal(t.statistics()[0].productViews, 1);
});

test("Duplicate ID with changed type not counted", async () => {
  const t = setup();
  const payload = event();

  await t.record(payload);

  const result = await t.record({
    ...payload,
    eventType: "outbound_click",
  });

  assert.equal(result.counted, false);
  assert.equal(t.statistics()[0].outboundClicks, 0);
});

test("Uppercase UUID cannot bypass deduplication", async () => {
  const t = setup();
  const payload = event();

  await t.record(payload);

  const result = await t.record({
    ...payload,
    eventId: payload.eventId.toUpperCase(),
  });

  assert.equal(result.counted, false);
  assert.equal(t.events().length, 1);
});

// =======================================================
// SECURITY AND PRODUCT ELIGIBILITY
// =======================================================

test("Foreign shop rejected before transaction", async () => {
  const t = setup();

  const result = await t.record(event(), {
    shop: "foreign.myshopify.com",
  });

  assert.equal(result.accepted, false);
  assert.equal(t.transactionCount(), 0);
});

test("Client supplied customer ID rejected", async () => {
  const t = setup();

  const result = await t.record({
    ...event(),
    customerId: "client-supplied",
  });

  assert.equal(result.accepted, false);
  assert.equal(t.transactionCount(), 0);
});

test("Missing publication rejected", async () => {
  const t = setup();

  const result = await t.record(event(), {
    publication: null,
  });

  assert.equal(result.accepted, false);
  assert.equal(t.transactionCount(), 0);
});

test("Publication product mismatch rejected", async () => {
  const t = setup();

  const result = await t.record(event(), {
    publication: {
      ...publication,
      shopifyProductId: "gid://shopify/Product/999",
    },
  });

  assert.equal(result.accepted, false);
  assert.equal(t.transactionCount(), 0);
});

test("Ineligible publication rejected", async () => {
  const t = setup();

  const result = await t.record(event(), {
    publication: {
      ...publication,
      eligible: false,
    },
  });

  assert.equal(result.counted, false);
  assert.equal(t.transactionCount(), 0);
});

test("Missing local product rejected", async () => {
  const t = setup();
  t.setProduct(null);

  assert.equal((await t.record(event())).counted, false);
  assert.equal(t.events().length, 0);
});

for (const status of ["inactive", "draft", "deleted"]) {
  test(`Local status ${status} rejected`, async () => {
    const t = setup();

    t.setProduct({ ...product, status });

    assert.equal((await t.record(event())).counted, false);
    assert.equal(t.events().length, 0);
  });
}

test("Locked product rejected", async () => {
  const t = setup();

  t.setProduct({
    ...product,
    adminLocked: true,
  });

  assert.equal((await t.record(event())).counted, false);
  assert.equal(t.events().length, 0);
});

test("Pending status rejected", async () => {
  const t = setup();

  t.setProduct({
    ...product,
    vendorStatusChangePending: true,
  });

  assert.equal((await t.record(event())).counted, false);
  assert.equal(t.events().length, 0);
});

test("Changed ownership rejected", async () => {
  const t = setup();

  t.setProduct({
    ...product,
    customerId: "gid://shopify/Customer/999",
  });

  assert.equal((await t.record(event())).counted, false);
  assert.equal(t.events().length, 0);
});

test("Changed internal product ID rejected", async () => {
  const t = setup();

  t.setProduct({
    ...product,
    id: "different-product",
  });

  assert.equal((await t.record(event())).counted, false);
  assert.equal(t.events().length, 0);
});

// =======================================================
// DATE AND RETENTION
// =======================================================

test("New Berlin day creates new statistic", async () => {
  const t = setup();

  t.setTime("2026-12-30T22:59:59Z");
  await t.record(event());

  t.setTime("2026-12-30T23:00:00Z");
  await t.record(event());

  assert.equal(t.statistics().length, 2);

  assert.equal(
    t.statistics()[1].date.toISOString(),
    "2026-12-31T00:00:00.000Z"
  );
});

test("Event expiry is 24 hours", async () => {
  const t = setup();

  await t.record(event());

  const entry = t.events()[0];

  assert.equal(
    entry.expiresAt - entry.createdAt,
    86400000
  );
});

test("Duplicate event across midnight not counted again", async () => {
  const t = setup();
  const payload = event();

  t.setTime("2026-12-30T22:59:59Z");
  await t.record(payload);

  t.setTime("2026-12-30T23:00:00Z");

  const result = await t.record(payload);

  assert.equal(result.counted, false);
  assert.equal(t.statistics().length, 1);
});

test("Invalid server date rejected", async () => {
  const t = setup();
  t.setTime("invalid");

  assert.equal((await t.record(event())).counted, false);
  assert.equal(t.transactionCount(), 0);
});

// =======================================================
// TRANSACTION ROLLBACK
// =======================================================

test("Failed statistic write rolls back event", async () => {
  const t = setup();
  t.setWriteFailure(true);

  const result = await t.record(event());

  assert.equal(result.reason, "storage_error");
  assert.equal(t.events().length, 0);
  assert.equal(t.statistics().length, 0);
  assert.equal(t.transactionCount(), 1);
});

test("Failed event can be retried", async () => {
  const t = setup();
  const payload = event();

  t.setWriteFailure(true);
  await t.record(payload);

  t.setWriteFailure(false);

  assert.equal((await t.record(payload)).counted, true);
  assert.equal(t.statistics()[0].productViews, 1);
});

test("Statistics ownership mismatch rolls back", async () => {
  const t = setup();

  await t.record(event());

  t.setStatisticsOwner(
    "gid://shopify/Customer/999"
  );

  const result = await t.record(event());

  assert.equal(result.counted, false);
  assert.equal(t.events().length, 1);
  assert.equal(t.statistics()[0].productViews, 1);
});

// =======================================================
// BOUNDED TRANSACTION RETRIES
// =======================================================

test("Retry configuration correct", () => {
  assert.deepEqual(
    TRACKING_STORAGE_RETRY_CONFIG,
    {
      maxAttempts: 3,
      minDelayMs: 50,
      maxDelayMs: 150,
    }
  );
});

test("Successful transaction not retried", async () => {
  const t = setup();

  assert.equal((await t.record(event())).counted, true);
  assert.equal(t.transactionCount(), 1);
  assert.equal(t.delays.length, 0);
});

test("One transaction conflict recovered", async () => {
  const t = setup({
    failures: ["P2034"],
  });

  assert.equal((await t.record(event())).counted, true);
  assert.equal(t.transactionCount(), 2);
  assert.equal(t.statistics()[0].productViews, 1);
});

test("Two transaction conflicts recovered", async () => {
  const t = setup({
    failures: ["P2034", "P2034"],
  });

  assert.equal((await t.record(event())).counted, true);
  assert.equal(t.transactionCount(), 3);
  assert.equal(t.delays.length, 2);
  assert.equal(t.statistics()[0].productViews, 1);
});

test("Three conflicts stop further retries", async () => {
  const t = setup({
    failures: ["P2034", "P2034", "P2034"],
  });

  const result = await t.record(event());

  assert.equal(result.reason, "transaction_conflict");
  assert.equal(t.transactionCount(), 3);
  assert.equal(t.delays.length, 2);
  assert.equal(t.events().length, 0);
  assert.equal(t.statistics().length, 0);
});

test("Other database errors not retried", async () => {
  const t = setup({
    failures: ["P2002"],
  });

  assert.equal(
    (await t.record(event())).reason,
    "storage_error"
  );

  assert.equal(t.transactionCount(), 1);
  assert.equal(t.delays.length, 0);
});

test("Retry delay lower bound", async () => {
  const t = setup({
    failures: ["P2034"],
    random: 0,
  });

  await t.record(event());

  assert.deepEqual(t.delays, [50]);
});

test("Retry delay upper bound", async () => {
  const t = setup({
    failures: ["P2034"],
    random: 0.999999,
  });

  await t.record(event());

  assert.deepEqual(t.delays, [150]);
});

test("Commit conflict rolls back and retries same event", async () => {
  const t = setup({
    commitFailures: ["P2034", "P2034"],
  });

  const payload = event();

  assert.equal((await t.record(payload)).counted, true);

  assert.equal(t.transactionCount(), 3);
  assert.equal(t.timeCalls(), 1);
  assert.equal(t.attemptedEvents.length, 3);

  for (const entry of t.attemptedEvents) {
    assert.equal(entry.eventId, payload.eventId);

    assert.equal(
      entry.createdAt.toISOString(),
      "2026-12-30T08:00:00.000Z"
    );

    assert.equal(
      entry.expiresAt.toISOString(),
      "2026-12-31T08:00:00.000Z"
    );
  }

  assert.equal(t.events().length, 1);
  assert.equal(t.statistics()[0].productViews, 1);
});

test("Repeated commit conflicts leave no partial writes", async () => {
  const t = setup({
    commitFailures: ["P2034", "P2034", "P2034"],
  });

  const result = await t.record(event());

  assert.equal(result.reason, "transaction_conflict");
  assert.equal(t.transactionCount(), 3);
  assert.equal(t.events().length, 0);
  assert.equal(t.statistics().length, 0);
});

test("Duplicate after conflict not counted", async () => {
  const t = setup({
    failures: [null, "P2034"],
  });

  const payload = event();

  await t.record(payload);

  const result = await t.record(payload);

  assert.equal(result.reason, "duplicate_event");
  assert.equal(result.counted, false);
  assert.equal(t.transactionCount(), 3);
  assert.equal(t.events().length, 1);
  assert.equal(t.statistics()[0].productViews, 1);
});
