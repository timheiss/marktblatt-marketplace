import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  validateTrackingEvent,
  getBestsellerDateRange,
} from "../app/services/tracking-core.server.js";

import {
  createTrackingPublicationService,
} from "../app/services/tracking-publication.server.js";

import {
  createTrackingStorageService,
} from "../app/services/tracking-storage.server.js";

import {
  createTrackingCleanupService,
} from "../app/services/tracking-cleanup.server.js";

import {
  createTrackingCleanupScheduler,
} from "../app/services/tracking-cleanup-scheduler.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const publicationId = "gid://shopify/Publication/123";
const DAY_MS = 86400000;

function makeProduct(id, customerId) {
  return {
    id: `marketplace-product-${id}`,
    customerId: `gid://shopify/Customer/${customerId}`,
    shopifyProductId: `gid://shopify/Product/${id}`,
    status: "active",
    adminLocked: false,
    vendorStatusChangePending: false,
    updatedAt: new Date("2026-12-30T08:00:00Z"),
  };
}

function event(
  productId = "789",
  eventType = "product_view"
) {
  return {
    eventId: randomUUID(),
    productId,
    eventType,
  };
}

function setup() {
  const products = new Map([
    ["gid://shopify/Product/789", makeProduct("789", "456")],
    ["gid://shopify/Product/790", makeProduct("790", "457")],
  ]);

  const remoteProducts = new Map(
    [...products].map(([key, product]) => [
      key,
      {
        id: key,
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
      },
    ])
  );

  let time = new Date("2026-12-30T08:00:00Z");
  let events = new Map();
  let statistics = new Map();

  let apiCalls = 0;
  let transactions = 0;
  let failWrite = false;
  let failApi = false;
  let lockAvailable = true;
  let beforeStorage = null;

  const logs = [];
  const timers = new Map();

  let timerId = 0;

  const productModel = {
    async findUnique({ where }) {
      const product = products.get(
        where.shopifyProductId
      );

      return product
        ? structuredClone(product)
        : null;
    },
  };

  function eventModel(store) {
    return {
      async createMany({ data, skipDuplicates }) {
        assert.equal(skipDuplicates, true);

        const entry = data[0];

        if (store.has(entry.eventId)) {
          return { count: 0 };
        }

        store.set(
          entry.eventId,
          structuredClone(entry)
        );

        return { count: 1 };
      },

      async findMany({ where, take }) {
        return [...store.values()]
          .filter(
            (row) =>
              row.expiresAt <= where.expiresAt.lte
          )
          .sort(
            (a, b) =>
              a.expiresAt - b.expiresAt ||
              a.eventId.localeCompare(b.eventId)
          )
          .slice(0, take)
          .map(({ eventId }) => ({ eventId }));
      },

      async deleteMany({ where }) {
        let count = 0;

        for (const id of where.eventId.in) {
          const row = store.get(id);

          if (
            row &&
            row.expiresAt <= where.expiresAt.lte
          ) {
            store.delete(id);
            count++;
          }
        }

        return { count };
      },
    };
  }

  function statisticsModel(store) {
    function keyOf(where) {
      const { productId, date } =
        where.productId_date;

      return productId + ":" + date.toISOString();
    }

    return {
      async findUnique({ where }) {
        return store.get(keyOf(where)) ?? null;
      },

      async upsert({ where, create, update }) {
        if (failWrite) {
          throw new Error("Simulated write failure");
        }

        const key = keyOf(where);
        const row = store.get(key);

        if (!row) {
          store.set(key, structuredClone(create));
        } else {
          for (const [field, operation]
            of Object.entries(update)) {
            row[field] += operation.increment;
          }
        }
      },
    };
  }

  const db = {
    marketplaceProduct: productModel,

    get marketplaceTrackingEvent() {
      return eventModel(events);
    },

    async $transaction(fn) {
      transactions++;

      const nextEvents = structuredClone(events);
      const nextStatistics =
        structuredClone(statistics);

      const tx = {
        marketplaceProduct: productModel,
        marketplaceTrackingEvent:
          eventModel(nextEvents),

        marketplaceProductStatistics:
          statisticsModel(nextStatistics),

        async $queryRaw(strings) {
          assert.match(
            strings.join(""),
            /714202626,\s*1/
          );

          return [{
            acquired: lockAvailable,
          }];
        },
      };

      const result = await fn(tx);

      events = nextEvents;
      statistics = nextStatistics;

      return result;
    },
  };

  const admin = {
    async graphql(query, options) {
      apiCalls++;

      assert.match(query, /publishedOnPublication/);

      assert.equal(
        options.variables.publicationId,
        publicationId
      );

      assert.ok(
        options.signal instanceof AbortSignal
      );

      if (failApi) {
        throw new Error("Simulated API failure");
      }

      return Response.json({
        data: {
          product:
            remoteProducts.get(
              options.variables.id
            ) ?? null,
        },
      });
    },
  };

  const publicationService =
    createTrackingPublicationService({
      db,
      now: () => time.getTime(),
    });

  const storageService =
    createTrackingStorageService({
      db,
      now: () => new Date(time),
      sleep: async () => {},
    });

  const cleanupService =
    createTrackingCleanupService({
      db,
      now: () => new Date(time),
    });

  const scheduler =
    createTrackingCleanupScheduler({
      db,

      env: {
        NODE_ENV: "production",
        MARKTBLATT_SHOP: shop,
        MARKTBLATT_TRACKING_CLEANUP_ENABLED: "true",
        MARKTBLATT_TRACKING_ENABLED: "false",
      },

      schedule(fn, delay) {
        const id = ++timerId;

        timers.set(id, { fn, delay });

        return id;
      },

      cancel(id) {
        timers.delete(id);
      },

      logger: {
        info(label, value) {
          logs.push(JSON.parse(value));
        },
      },
    });

  // Simulated orchestration only.
  // The actual HTTP route is not implemented here.
  async function processEvent(payload) {
    const validation =
      validateTrackingEvent(payload);

    if (!validation.valid) {
      return {
        counted: false,
        reason: validation.reason,
      };
    }

    const publication =
      await publicationService.check({
        shop,
        admin,
        publicationId,
        shopifyProductId:
          validation.event.shopifyProductId,
      });

    if (!publication.eligible) {
      return {
        counted: false,
        reason: publication.reason,
      };
    }

    if (beforeStorage) {
      await beforeStorage();
    }

    return storageService.record({
      shop,
      payload,
      publication,
    });
  }

  return {
    processEvent,

    cleanup: () =>
      cleanupService.cleanup({ shop }),

    scheduler,
    logs,

    async fireScheduler() {
      const next = timers.entries().next().value;

      assert.ok(next);

      const [id, timer] = next;

      timers.delete(id);

      await timer.fn();
    },

    events: () => [...events.values()],
    statistics: () => [...statistics.values()],
    apiCalls: () => apiCalls,
    transactions: () => transactions,

    advance(ms) {
      time = new Date(time.getTime() + ms);
    },

    setTime(value) {
      time = new Date(value);
    },

    setProduct(id, changes) {
      const key = `gid://shopify/Product/${id}`;

      Object.assign(products.get(key), changes);
    },

    setRemote(id, changes) {
      const key = `gid://shopify/Product/${id}`;

      Object.assign(remoteProducts.get(key), changes);
    },

    setWriteFailure(value) {
      failWrite = value;
    },

    setApiFailure(value) {
      failApi = value;
    },

    setLockAvailable(value) {
      lockAvailable = value;
    },

    setBeforeStorage(fn) {
      beforeStorage = fn;
    },
  };
}

// =======================================================
// COMPLETE EVENT PROCESSING
// =======================================================

test("Product view processed across services", async () => {
  const t = setup();

  const result = await t.processEvent(event());

  assert.equal(result.counted, true);
  assert.equal(t.events().length, 1);
  assert.equal(t.statistics()[0].productViews, 1);
  assert.equal(t.apiCalls(), 1);
});

test("Outbound click processed across services", async () => {
  const t = setup();

  const result = await t.processEvent(
    event("789", "outbound_click")
  );

  assert.equal(result.counted, true);
  assert.equal(t.statistics()[0].outboundClicks, 1);
  assert.equal(t.statistics()[0].productViews, 0);
});

test("Views and clicks share one daily statistic", async () => {
  const t = setup();

  await t.processEvent(event());

  await t.processEvent(
    event("789", "outbound_click")
  );

  assert.equal(t.statistics().length, 1);
  assert.equal(t.statistics()[0].productViews, 1);
  assert.equal(t.statistics()[0].outboundClicks, 1);
  assert.equal(t.apiCalls(), 1);
});

test("Duplicate event counted only once", async () => {
  const t = setup();
  const payload = event();

  await t.processEvent(payload);

  const result = await t.processEvent(payload);

  assert.equal(result.reason, "duplicate_event");
  assert.equal(result.counted, false);
  assert.equal(t.events().length, 1);
  assert.equal(t.statistics()[0].productViews, 1);
});

test("Different vendors receive separate statistics", async () => {
  const t = setup();

  await t.processEvent(event("789"));
  await t.processEvent(event("790"));

  const owners = t.statistics()
    .map((row) => row.customerId)
    .sort();

  assert.deepEqual(owners, [
    "gid://shopify/Customer/456",
    "gid://shopify/Customer/457",
  ]);

  assert.equal(t.statistics().length, 2);
});

// =======================================================
// SECURITY BETWEEN SERVICES
// =======================================================

test("Invalid payload never reaches publication or storage", async () => {
  const t = setup();

  const result = await t.processEvent({
    ...event(),
    customerId: "forged-customer",
  });

  assert.equal(result.counted, false);
  assert.equal(t.apiCalls(), 0);
  assert.equal(t.transactions(), 0);
});

test("Unknown product never reaches storage", async () => {
  const t = setup();

  const result = await t.processEvent(
    event("999")
  );

  assert.equal(result.counted, false);
  assert.equal(t.apiCalls(), 0);
  assert.equal(t.transactions(), 0);
});

test("Unpublished product never reaches storage", async () => {
  const t = setup();

  t.setRemote("789", {
    publishedOnPublication: false,
  });

  assert.equal(
    (await t.processEvent(event())).counted,
    false
  );

  assert.equal(t.transactions(), 0);
});

test("Remote ownership mismatch prevents storage", async () => {
  const t = setup();

  t.setRemote("789", {
    marketplaceCustomerId: {
      value: "gid://shopify/Customer/999",
    },
  });

  assert.equal(
    (await t.processEvent(event())).counted,
    false
  );

  assert.equal(t.events().length, 0);
  assert.equal(t.transactions(), 0);
});

test("Local deactivation overrides cached publication", async () => {
  const t = setup();

  await t.processEvent(event());

  t.setProduct("789", {
    status: "inactive",
  });

  assert.equal(
    (await t.processEvent(event())).counted,
    false
  );

  assert.equal(t.events().length, 1);
  assert.equal(t.apiCalls(), 1);
});

test("Status change between publication and storage rejected", async () => {
  const t = setup();

  t.setBeforeStorage(() => {
    t.setProduct("789", {
      adminLocked: true,
    });
  });

  assert.equal(
    (await t.processEvent(event())).counted,
    false
  );

  assert.equal(t.events().length, 0);
  assert.equal(t.statistics().length, 0);
});

test("Ownership change between services rejected", async () => {
  const t = setup();

  t.setBeforeStorage(() => {
    t.setProduct("789", {
      customerId: "gid://shopify/Customer/999",
    });
  });

  assert.equal(
    (await t.processEvent(event())).counted,
    false
  );

  assert.equal(t.events().length, 0);
});

test("Expired cache and API failure prevent new storage", async () => {
  const t = setup();

  await t.processEvent(event());

  t.advance(60000);
  t.setApiFailure(true);

  assert.equal(
    (await t.processEvent(event())).counted,
    false
  );

  assert.equal(t.events().length, 1);
  assert.equal(t.transactions(), 1);
});

test("Storage failure leaves no partial event", async () => {
  const t = setup();

  t.setWriteFailure(true);

  assert.equal(
    (await t.processEvent(event())).counted,
    false
  );

  assert.equal(t.events().length, 0);
  assert.equal(t.statistics().length, 0);
});

// =======================================================
// DATE WINDOW AND EVENT LIFECYCLE
// =======================================================

test("Berlin midnight separates daily statistics", async () => {
  const t = setup();

  t.setTime("2026-12-30T22:59:59Z");
  await t.processEvent(event());

  t.setTime("2026-12-30T23:00:00Z");
  await t.processEvent(event());

  assert.equal(t.statistics().length, 2);

  assert.deepEqual(
    t.statistics().map(
      (row) => row.date.toISOString()
    ),
    [
      "2026-12-30T00:00:00.000Z",
      "2026-12-31T00:00:00.000Z",
    ]
  );
});

test("Fourteen day range selects correct daily statistics", async () => {
  const t = setup();

  for (const date of [
    "2026-12-16T12:00:00Z",
    "2026-12-17T12:00:00Z",
    "2026-12-30T12:00:00Z",
  ]) {
    t.setTime(date);

    await t.processEvent(
      event("789", "outbound_click")
    );
  }

  const range = getBestsellerDateRange(
    new Date("2026-12-30T12:00:00Z")
  );

  const total = t.statistics()
    .filter(
      (row) =>
        row.date >= range.startDate &&
        row.date < range.endExclusive
    )
    .reduce(
      (sum, row) => sum + row.outboundClicks,
      0
    );

  assert.equal(total, 2);
  assert.equal(t.statistics().length, 3);
});

test("Cleanup preserves event before 24 hour boundary", async () => {
  const t = setup();

  await t.processEvent(event());

  t.advance(DAY_MS - 1);

  const result = await t.cleanup();

  assert.equal(result.success, true);
  assert.equal(result.deleted, 0);
  assert.equal(t.events().length, 1);
});

test("Cleanup removes expired event but preserves statistics", async () => {
  const t = setup();

  await t.processEvent(event());

  t.advance(DAY_MS);

  const result = await t.cleanup();

  assert.equal(result.deleted, 1);
  assert.equal(t.events().length, 0);
  assert.equal(t.statistics()[0].productViews, 1);
});

test("Cleanup preserves newer event and both daily counters", async () => {
  const t = setup();

  await t.processEvent(event());

  t.advance(DAY_MS - 1000);

  await t.processEvent(
    event("789", "outbound_click")
  );

  t.advance(1000);

  assert.equal(
    (await t.cleanup()).deleted,
    1
  );

  assert.equal(t.events().length, 1);

  assert.equal(
    t.statistics().reduce(
      (sum, row) => sum + row.productViews,
      0
    ),
    1
  );

  assert.equal(
    t.statistics().reduce(
      (sum, row) => sum + row.outboundClicks,
      0
    ),
    1
  );
});

// =======================================================
// SCHEDULER INTEGRATION
// =======================================================

test("Scheduler cleanup preserves aggregated statistics", async () => {
  const t = setup();

  // Scheduler uses the real current server time.
  // Create an event with a historical expiry.
  t.setTime("2000-01-01T00:00:00Z");

  await t.processEvent(event());

  assert.equal(t.scheduler.start(), true);

  try {
    await t.fireScheduler();

    assert.equal(t.events().length, 0);
    assert.equal(t.statistics()[0].productViews, 1);
    assert.equal(t.logs[0].success, true);
    assert.equal(t.logs[0].deleted, 1);
  } finally {
    await t.scheduler.stop();
  }
});

test("Scheduler skips cleanup when advisory lock unavailable", async () => {
  const t = setup();

  t.setTime("2000-01-01T00:00:00Z");

  await t.processEvent(event());

  t.setLockAvailable(false);

  assert.equal(t.scheduler.start(), true);

  try {
    await t.fireScheduler();

    assert.equal(t.events().length, 1);
    assert.equal(t.statistics()[0].productViews, 1);

    assert.equal(
      t.logs[0].reason,
      "lock_unavailable"
    );
  } finally {
    await t.scheduler.stop();
  }
});
