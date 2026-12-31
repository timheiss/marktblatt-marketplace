import test from "node:test";
import assert from "node:assert/strict";

import {
  createTrackingCleanupService,
  TRACKING_CLEANUP_CONFIG,
} from "../app/services/tracking-cleanup.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const now = new Date("2026-12-30T09:00:00Z");

function entry(id, offset) {
  return {
    eventId: String(id),
    expiresAt: new Date(now.getTime() + offset),
  };
}

function setup(initial = []) {
  let events = structuredClone(initial);
  let findCalls = 0;
  let deleteCalls = 0;
  let failFind = false;
  let failDelete = false;
  let failAfter = Infinity;
  let time = new Date(now);

  let beforeDelete = null;
  let beforeFind = null;
  let customFind = null;
  let customDelete = null;

  const cutoffs = [];

  const statistics = Object.freeze({
    productViews: 150,
    outboundClicks: 30,
  });

  const db = {
    marketplaceTrackingEvent: {
      async findMany({ where, take, select, orderBy }) {
        findCalls++;

        assert.equal(take, 1000);
        assert.equal(select.eventId, true);

        assert.deepEqual(orderBy, [
          { expiresAt: "asc" },
          { eventId: "asc" },
        ]);

        cutoffs.push(
          where.expiresAt.lte.toISOString()
        );

        if (beforeFind) {
          await beforeFind();
        }

        if (failFind) {
          throw new Error("Read failed");
        }

        if (customFind) {
          return customFind();
        }

        return events
          .filter(
            (row) => row.expiresAt <= where.expiresAt.lte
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
        deleteCalls++;

        if (failDelete || deleteCalls > failAfter) {
          throw new Error("Delete failed");
        }

        assert.ok(
          where.expiresAt.lte instanceof Date
        );

        assert.ok(
          where.eventId.in.length <= 1000
        );

        if (beforeDelete) {
          beforeDelete(events);
        }

        if (customDelete) {
          return customDelete();
        }

        const ids = new Set(where.eventId.in);
        const previous = events.length;

        events = events.filter(
          (row) =>
            !ids.has(row.eventId) ||
            row.expiresAt > where.expiresAt.lte
        );

        return {
          count: previous - events.length,
        };
      },
    },

    get marketplaceProductStatistics() {
      throw new Error(
        "Statistics must not be accessed"
      );
    },
  };

  const service = createTrackingCleanupService({
    db,
    now: () => time,
  });

  return {
    cleanup: (overrides = {}) =>
      service.cleanup({ shop, ...overrides }),

    events: () => events,
    statistics: () => statistics,
    findCalls: () => findCalls,
    deleteCalls: () => deleteCalls,

    cutoffs,

    setFindFailure(value) {
      failFind = value;
    },

    setDeleteFailure(value) {
      failDelete = value;
    },

    setFailAfter(value) {
      failAfter = value;
    },

    setTime(value) {
      time = new Date(value);
    },

    setBeforeDelete(fn) {
      beforeDelete = fn;
    },

    setBeforeFind(fn) {
      beforeFind = fn;
    },

    setCustomFind(fn) {
      customFind = fn;
    },

    setCustomDelete(fn) {
      customDelete = fn;
    },
  };
}

// =======================================================
// CONFIGURATION
// =======================================================

test("Cleanup configuration correct", () => {
  assert.deepEqual(
    TRACKING_CLEANUP_CONFIG,
    {
      intervalMs: 900000,
      batchSize: 1000,
      maxBatches: 10,
    }
  );
});

test("Invalid database client rejected", () => {
  for (const db of [
    null,
    {},
    { marketplaceTrackingEvent: {} },
  ]) {
    assert.throws(
      () => createTrackingCleanupService({ db }),
      TypeError
    );
  }
});

// =======================================================
// EXPIRATION AND DATA PROTECTION
// =======================================================

test("Expired event deleted", async () => {
  const t = setup([entry("expired", -1)]);
  const result = await t.cleanup();

  assert.equal(result.success, true);
  assert.equal(result.deleted, 1);
  assert.equal(t.events().length, 0);
});

test("Future event preserved", async () => {
  const t = setup([entry("valid", 1)]);
  const result = await t.cleanup();

  assert.equal(result.deleted, 0);
  assert.equal(t.events().length, 1);
  assert.equal(t.deleteCalls(), 0);
});

test("Exact expiry boundary deleted", async () => {
  const t = setup([entry("boundary", 0)]);

  assert.equal(
    (await t.cleanup()).deleted,
    1
  );
});

test("Mixed events handled correctly", async () => {
  const t = setup([
    entry("expired", -100),
    entry("valid", 100),
  ]);

  await t.cleanup();

  assert.equal(t.events().length, 1);
  assert.equal(t.events()[0].eventId, "valid");
});

test("Empty database handled", async () => {
  const t = setup();
  const result = await t.cleanup();

  assert.equal(result.success, true);
  assert.equal(result.deleted, 0);
  assert.equal(result.batches, 0);
  assert.equal(t.deleteCalls(), 0);
});

test("Foreign shop rejected before database access", async () => {
  const t = setup([entry("expired", -1)]);

  const result = await t.cleanup({
    shop: "foreign.myshopify.com",
  });

  assert.equal(result.reason, "invalid_shop");
  assert.equal(t.findCalls(), 0);
  assert.equal(t.deleteCalls(), 0);
});

test("Missing shop rejected", async () => {
  const t = setup([entry("expired", -1)]);

  const result = await t.cleanup({
    shop: undefined,
  });

  assert.equal(result.reason, "invalid_shop");
  assert.equal(t.findCalls(), 0);
});

test("Aggregated product statistics preserved", async () => {
  const t = setup([entry("expired", -1)]);

  assert.equal(
    (await t.cleanup()).success,
    true
  );

  assert.deepEqual(t.statistics(), {
    productViews: 150,
    outboundClicks: 30,
  });
});

// =======================================================
// BATCH PROCESSING
// =======================================================

test("Multiple batches processed", async () => {
  const t = setup(
    Array.from(
      { length: 2500 },
      (_, i) => entry(i, -1)
    )
  );

  const result = await t.cleanup();

  assert.equal(result.deleted, 2500);
  assert.equal(result.batches, 3);
  assert.equal(t.events().length, 0);
});

test("Exact batch size handled correctly", async () => {
  const t = setup(
    Array.from(
      { length: 1000 },
      (_, i) => entry(i, -1)
    )
  );

  const result = await t.cleanup();

  assert.equal(result.success, true);
  assert.equal(result.deleted, 1000);
  assert.equal(result.batches, 1);
  assert.equal(t.events().length, 0);
});

test("Maximum deletion limit enforced", async () => {
  const t = setup(
    Array.from(
      { length: 12000 },
      (_, i) => entry(i, -1)
    )
  );

  const result = await t.cleanup();

  assert.equal(result.deleted, 10000);
  assert.equal(result.batches, 10);
  assert.equal(
    result.reason,
    "batch_limit_reached"
  );

  assert.equal(t.events().length, 2000);
});

test("Remaining events cleaned next run", async () => {
  const t = setup(
    Array.from(
      { length: 11000 },
      (_, i) => entry(i, -1)
    )
  );

  await t.cleanup();

  const result = await t.cleanup();

  assert.equal(result.deleted, 1000);
  assert.equal(t.events().length, 0);
});

test("Cleanup is idempotent", async () => {
  const t = setup([entry("expired", -1)]);

  assert.equal(
    (await t.cleanup()).deleted,
    1
  );

  assert.equal(
    (await t.cleanup()).deleted,
    0
  );

  assert.equal(t.deleteCalls(), 1);
});

// =======================================================
// ERROR HANDLING
// =======================================================

test("Read failure handled", async () => {
  const t = setup([entry("expired", -1)]);
  t.setFindFailure(true);

  const result = await t.cleanup();

  assert.equal(result.success, false);
  assert.equal(result.reason, "cleanup_error");
  assert.equal(t.deleteCalls(), 0);
});

test("Deletion failure handled", async () => {
  const t = setup([entry("expired", -1)]);
  t.setDeleteFailure(true);

  const result = await t.cleanup();

  assert.equal(result.success, false);
  assert.equal(t.events().length, 1);
});

test("Partial cleanup reported correctly", async () => {
  const t = setup(
    Array.from(
      { length: 1500 },
      (_, i) => entry(i, -1)
    )
  );

  t.setFailAfter(1);

  const result = await t.cleanup();

  assert.equal(result.success, false);
  assert.equal(result.deleted, 1000);
  assert.equal(result.batches, 1);
  assert.equal(t.events().length, 500);
});

test("Cleanup can recover after failure", async () => {
  const t = setup([entry("expired", -1)]);

  t.setDeleteFailure(true);
  await t.cleanup();

  t.setDeleteFailure(false);

  assert.equal(
    (await t.cleanup()).deleted,
    1
  );
});

test("Invalid server date rejected", async () => {
  const t = setup([entry("expired", -1)]);
  t.setTime("invalid");

  const result = await t.cleanup();

  assert.equal(result.reason, "invalid_date");
  assert.equal(t.findCalls(), 0);
});

test("Invalid database read response rejected", async () => {
  const t = setup();

  t.setCustomFind(() => null);

  const result = await t.cleanup();

  assert.equal(result.success, false);
  assert.equal(result.reason, "cleanup_error");
  assert.equal(t.deleteCalls(), 0);
});

test("Oversized database batch rejected", async () => {
  const t = setup();

  t.setCustomFind(() =>
    Array.from(
      { length: 1001 },
      (_, i) => ({ eventId: String(i) })
    )
  );

  const result = await t.cleanup();

  assert.equal(result.success, false);
  assert.equal(t.deleteCalls(), 0);
});

test("Invalid event ID from database rejected", async () => {
  const t = setup();

  t.setCustomFind(() => [
    { eventId: null },
  ]);

  const result = await t.cleanup();

  assert.equal(result.success, false);
  assert.equal(t.deleteCalls(), 0);
});

test("Invalid deletion count rejected", async () => {
  for (const count of [-1, 2, 0.5, null]) {
    const t = setup([entry("expired", -1)]);

    t.setCustomDelete(() => ({ count }));

    const result = await t.cleanup();

    assert.equal(result.success, false);
    assert.equal(result.reason, "cleanup_error");
  }
});

// =======================================================
// CONCURRENT CHANGES AND EXECUTION
// =======================================================

test("Expiry checked again during deletion", async () => {
  const t = setup([entry("changed", -1)]);

  t.setBeforeDelete((events) => {
    events[0].expiresAt =
      new Date(now.getTime() + 1000);
  });

  const result = await t.cleanup();

  assert.equal(result.deleted, 0);
  assert.equal(t.events().length, 1);
});

test("Cutoff remains fixed during all batches", async () => {
  const t = setup([
    ...Array.from(
      { length: 1500 },
      (_, i) => entry(i, -1)
    ),
    entry("future", 1000),
  ]);

  t.setBeforeDelete(() => {
    t.setTime(
      new Date(now.getTime() + 2000)
    );
  });

  const result = await t.cleanup();

  assert.equal(result.deleted, 1500);
  assert.equal(t.events().length, 1);
  assert.equal(t.events()[0].eventId, "future");

  assert.equal(
    new Set(t.cutoffs).size,
    1
  );

  assert.equal(
    t.cutoffs[0],
    now.toISOString()
  );
});

test("Concurrent cleanup prevented", {
  timeout: 5000,
}, async () => {
  const t = setup([entry("expired", -1)]);

  let release;

  const gate = new Promise((resolve) => {
    release = resolve;
  });

  t.setBeforeFind(() => gate);

  const first = t.cleanup();

  try {
    const second = await t.cleanup();

    assert.equal(
      second.reason,
      "already_running"
    );

    assert.equal(second.deleted, 0);
  } finally {
    release();
  }

  assert.equal(
    (await first).deleted,
    1
  );
});

test("Cleanup lock released after failed run", async () => {
  const t = setup([entry("expired", -1)]);

  t.setFindFailure(true);

  assert.equal(
    (await t.cleanup()).success,
    false
  );

  t.setFindFailure(false);

  const result = await t.cleanup();

  assert.equal(result.success, true);
  assert.equal(result.deleted, 1);
});
