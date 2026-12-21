import assert from "node:assert/strict";

import {
  findRetryableStripeEvents,
} from "../app/services/stripe-webhook-recovery.server.js";

const now = Date.now();

const base = {
  eventId: "evt_100001",
  eventType: "customer.subscription.updated",
  stripeSubscriptionId: "sub_100001",
  customerId: null,
  status: "received",
  processingToken: null,
  attempts: 0,
  receivedAt: new Date(now - 600000),
  updatedAt: new Date(now - 600000),
  lastError: null,
};

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function createMock({
  records = [base],
  locks = [],
  lockFailure = false,
} = {}) {
  const calls = [];

  const db = {
    stripeWebhookEvent: {
      async findMany(query) {
        calls.push("events");

        assert.equal(query.where.customerId, null);
        assert.equal(query.where.processingToken, null);
        assert.equal(query.where.attempts.lt, 10);

        assert.equal(
          query.where.OR[0].status,
          "received"
        );

        assert.equal(
          query.where.OR[1].status,
          "failed"
        );

        assert.equal(
          query.where.OR[1].updatedAt.lte.getTime(),
          now - 300000
        );

        assert.equal(
          query.select.processingToken,
          undefined
        );

        return records.slice(0, query.take).map(
          ({ processingToken, ...record }) => record
        );
      },
    },

    stripeCustomerSyncLock: {
      async findMany(query) {
        calls.push("locks");

        if (lockFailure) {
          throw new Error("LOCK_READ_FAILED");
        }

        assert.equal(
          query.select.processingToken,
          undefined
        );

        return locks
          .filter((lock) =>
            query.where.eventId.in.includes(lock.eventId)
          )
          .map(({ eventId }) => ({ eventId }));
      },
    },
  };

  return {
    db,
    calls,
    run(options = {}) {
      return findRetryableStripeEvents(db, {
        now,
        ...options,
      });
    },
  };
}

await test(
  "Neues Ereignis ohne Sperre wiederholbar",
  async () => {
    const mock = createMock();
    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.readOnly, true);
    assert.equal(result.count, 1);
    assert.equal(result.blockedCount, 0);
    assert.deepEqual(mock.calls, ["events", "locks"]);
  }
);

await test(
  "Verbliebene Kundensperre verhindert Auswahl",
  async () => {
    const mock = createMock({
      locks: [{ eventId: base.eventId }],
    });

    const result = await mock.run();

    assert.equal(result.count, 0);
    assert.equal(result.blockedCount, 1);
    assert.equal(
      result.blocked[0].reason,
      "DURABLE_LOCK_PRESENT"
    );
  }
);

await test(
  "Vorhandene Kundenbindung verhindert Auswahl",
  async () => {
    const mock = createMock({
      records: [{
        ...base,
        customerId: "gid://shopify/Customer/100001",
      }],
    });

    const result = await mock.run();

    assert.equal(result.count, 0);
    assert.equal(
      result.blocked[0].reason,
      "CUSTOMER_ALREADY_BOUND"
    );
  }
);

await test(
  "Fehlendes Abonnement verhindert Auswahl",
  async () => {
    const mock = createMock({
      records: [{
        ...base,
        stripeSubscriptionId: null,
      }],
    });

    const result = await mock.run();

    assert.equal(result.count, 0);
    assert.equal(
      result.blocked[0].reason,
      "SUBSCRIPTION_UNRESOLVED"
    );
  }
);

await test(
  "Ungueltiges Abonnement verhindert Auswahl",
  async () => {
    const mock = createMock({
      records: [{
        ...base,
        stripeSubscriptionId: "invalid",
      }],
    });

    const result = await mock.run();

    assert.equal(result.count, 0);
  }
);

await test(
  "Fremde Ereignissperre blockiert Kandidat nicht",
  async () => {
    const mock = createMock({
      locks: [{ eventId: "evt_other" }],
    });

    const result = await mock.run();

    assert.equal(result.count, 1);
  }
);

await test(
  "Fehlgeschlagene Sperrabfrage blockiert Auswahl",
  async () => {
    const mock = createMock({
      lockFailure: true,
    });

    await assert.rejects(
      () => mock.run(),
      /LOCK_READ_FAILED/
    );
  }
);

await test(
  "Keine Ereignisse erfordern keine Sperrabfrage",
  async () => {
    const mock = createMock({ records: [] });
    const result = await mock.run();

    assert.equal(result.count, 0);
    assert.equal(result.blockedCount, 0);
    assert.deepEqual(mock.calls, ["events"]);
  }
);

await test(
  "Fehlende Sperrtabelle verhindert Auswahl",
  async () => {
    const mock = createMock();

    delete mock.db.stripeCustomerSyncLock;

    await assert.rejects(
      () => mock.run(),
      /DATABASE_REQUIRED/
    );
  }
);

await test(
  "Ergebnis enthaelt keinen Verarbeitungstoken",
  async () => {
    const mock = createMock();
    const result = await mock.run();

    assert.equal(
      "processingToken" in result.events[0],
      false
    );
  }
);

await test(
  "Blockierte und erlaubte Ereignisse getrennt",
  async () => {
    const mock = createMock({
      records: [
        base,
        {
          ...base,
          eventId: "evt_100002",
        },
      ],
      locks: [{ eventId: base.eventId }],
    });

    const result = await mock.run();

    assert.equal(result.scannedCount, 2);
    assert.equal(result.count, 1);
    assert.equal(result.blockedCount, 1);

    assert.equal(
      result.events[0].eventId,
      "evt_100002"
    );
  }
);

await test(
  "Weitere Kandidaten werden korrekt gemeldet",
  async () => {
    const mock = createMock({
      records: [
        base,
        {
          ...base,
          eventId: "evt_100002",
        },
      ],
    });

    const result = await mock.run({ limit: 1 });

    assert.equal(result.count, 1);
    assert.equal(result.hasMore, true);
    assert.equal(result.scannedCount, 1);
  }
);

console.log("");
console.log(
  `Alle ${passed} Stripe-Wiederholungspruefungen bestanden.`
);
