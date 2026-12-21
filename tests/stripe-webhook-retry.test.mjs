import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  retryStoredStripeEvents,
} from "../app/services/stripe-webhook-retry.server.js";

const eventId = "evt_100001";
const subscriptionId = "sub_100001";
const token = randomUUID();

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function createMock(options = {}) {
  const calls = [];

  const env = {
    STRIPE_WEBHOOK_ENABLED: "true",
    STRIPE_CUSTOMER_TAG_WRITES_ENABLED: "true",
    ...options.env,
  };

  const record = {
    eventId,
    stripeSubscriptionId: subscriptionId,
    status: "failed",
    customerId: null,
    processingToken: null,
    processedAt: null,
    ...options.record,
  };

  const db = {
    stripeWebhookEvent: {
      async findUnique() {
        calls.push("read");
        return { ...record };
      },
    },

    stripeCustomerSyncLock: {
      async findUnique() {
        calls.push("checkLock");

        return options.remainingLock
          ? { eventId }
          : null;
      },
    },
  };

  function finish() {
    record.status = "processed";
    record.processingToken = null;
    record.processedAt = new Date();
  }

  const dependencies = {
    env,

    async findEvents(database, query) {
      calls.push("select");

      assert.equal(database, db);
      assert.equal(query.limit, 20);

      return {
        success: true,
        readOnly: true,
        events: options.empty ? [] : [{
          eventId,
          stripeSubscriptionId: subscriptionId,
        }],
        blockedCount: 0,
        hasMore: false,
      };
    },

    async claimEvent(database, id) {
      calls.push("claim");

      assert.equal(database, db);
      assert.equal(id, eventId);

      if (options.claimFailure) {
        throw new Error("CLAIM_UNCONFIRMED");
      }

      if (options.claimBlocked) {
        return null;
      }

      record.status = "processing";
      record.processingToken = token;

      return token;
    },

    async processEvent(args) {
      calls.push("process");

      assert.equal(args.db, db);
      assert.equal(args.record.eventId, eventId);
      assert.equal(args.record.processingToken, token);
      assert.equal(args.record.status, "processing");

      if (options.processFailure) {
        throw new Error("PROCESSING_FAILED");
      }

      if (options.result) {
        return options.result;
      }

      if (!options.unconfirmedCompletion) {
        finish();
      }

      return {
        success: true,
        completed: true,
        released: true,
      };
    },

    async completeEvent(database, args) {
      calls.push("complete");

      assert.equal(database, db);
      assert.equal(args.processingToken, token);
      assert.equal(args.eventId, eventId);

      finish();
      return true;
    },

    async failEvent(database, args) {
      calls.push("fail");

      assert.equal(database, db);
      assert.equal(args.eventId, eventId);
      assert.equal(args.processingToken, token);

      if (options.boundFailure) {
        throw new Error("EVENT_FAILURE_CONFLICT");
      }

      record.status = "failed";
      record.processingToken = null;

      return true;
    },
  };

  return {
    calls,
    record,

    run(input = {}) {
      return retryStoredStripeEvents(
        {
          db,

          async loadAdmin() {
            throw new Error("REAL_ADMIN_FORBIDDEN");
          },

          ...input,
        },
        dependencies
      );
    },
  };
}

await test(
  "Deaktivierter Webhook blockiert Wiederholung",
  async () => {
    const mock = createMock({
      env: { STRIPE_WEBHOOK_ENABLED: "false" },
    });

    const result = await mock.run();

    assert.equal(result.reason, "RETRY_PROCESSING_DISABLED");
    assert.deepEqual(mock.calls, []);
  }
);

await test(
  "Fehlende Schreibfreigabe blockiert Wiederholung",
  async () => {
    const mock = createMock({
      env: {
        STRIPE_CUSTOMER_TAG_WRITES_ENABLED: "false",
      },
    });

    const result = await mock.run();

    assert.equal(result.success, false);
    assert.deepEqual(mock.calls, []);
  }
);

await test(
  "Ungueltige Durchlaufgrenze abgelehnt",
  async () => {
    const mock = createMock();

    await assert.rejects(
      () => mock.run({ limit: 21 }),
      /INVALID_RETRY_LIMIT/
    );

    assert.deepEqual(mock.calls, []);
  }
);

await test(
  "Keine Kandidaten erfordern keine Verarbeitung",
  async () => {
    const mock = createMock({ empty: true });
    const result = await mock.run();

    assert.equal(result.processed, 0);
    assert.deepEqual(mock.calls, ["select"]);
  }
);

await test(
  "Wiederholung erfolgreich abgeschlossen",
  async () => {
    const mock = createMock();
    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.processed, 1);
    assert.equal(mock.record.status, "processed");

    assert.deepEqual(mock.calls, [
      "select",
      "read",
      "claim",
      "process",
      "read",
      "checkLock",
    ]);
  }
);

for (const [name, record] of [
  [
    "Inzwischen gebundenes Ereignis uebersprungen",
    { customerId: "gid://shopify/Customer/100001" },
  ],
  [
    "Inzwischen reserviertes Ereignis uebersprungen",
    { processingToken: token },
  ],
  [
    "Inzwischen abgeschlossenes Ereignis uebersprungen",
    { status: "processed" },
  ],
  [
    "Geaendertes Abonnement uebersprungen",
    { stripeSubscriptionId: "sub_other" },
  ],
]) {
  await test(name, async () => {
    const mock = createMock({ record });
    const result = await mock.run();

    assert.equal(result.skipped, 1);
    assert.deepEqual(mock.calls, ["select", "read"]);
  });
}

await test(
  "Konkurrierende Reservierung verhindert Verarbeitung",
  async () => {
    const mock = createMock({ claimBlocked: true });
    const result = await mock.run();

    assert.equal(result.skipped, 1);
    assert.equal(mock.calls.includes("process"), false);
  }
);

await test(
  "Ungewisse Reservierung wird nicht wiederholt",
  async () => {
    const mock = createMock({ claimFailure: true });
    const result = await mock.run();

    assert.equal(result.unconfirmed, 1);
    assert.equal(mock.calls.includes("process"), false);
    assert.equal(mock.calls.includes("fail"), false);
  }
);

await test(
  "Fremder Shop wird kontrolliert abgeschlossen",
  async () => {
    const mock = createMock({
      result: {
        success: true,
        ignored: true,
        lockAcquired: false,
      },
    });

    const result = await mock.run();

    assert.equal(result.processed, 1);
    assert.equal(mock.calls.includes("complete"), true);
  }
);

await test(
  "Belegte Kundensperre erlaubt kontrollierten Fehlerstatus",
  async () => {
    const mock = createMock({
      result: {
        success: false,
        reason: "CUSTOMER_SYNC_LOCK_BUSY",
        lockAcquired: false,
      },
    });

    const result = await mock.run();

    assert.equal(result.notCompleted, 1);
    assert.equal(mock.calls.includes("fail"), true);
  }
);

await test(
  "Ungewisser Schreibstatus verhindert Freigabe",
  async () => {
    const mock = createMock({
      result: {
        success: false,
        reason: "WRITE_OR_COMPLETION_UNCONFIRMED",
        retryAllowed: false,
      },
    });

    const result = await mock.run();

    assert.equal(result.notCompleted, 1);
    assert.equal(mock.calls.includes("fail"), false);
    assert.equal(mock.calls.includes("complete"), false);
  }
);

await test(
  "Verarbeitungsfehler nutzt geschuetzte Fehlerbehandlung",
  async () => {
    const mock = createMock({
      processFailure: true,
    });

    const result = await mock.run();

    assert.equal(result.unconfirmed, 1);
    assert.equal(mock.calls.includes("fail"), true);
  }
);

await test(
  "Gebundenes Ereignis bleibt bei Fehler gesperrt",
  async () => {
    const mock = createMock({
      processFailure: true,
      boundFailure: true,
    });

    const result = await mock.run();

    assert.equal(result.unconfirmed, 1);
    assert.equal(mock.record.status, "processing");
    assert.equal(mock.record.processingToken, token);
  }
);

await test(
  "Nicht gespeicherter Abschluss wird nicht bestaetigt",
  async () => {
    const mock = createMock({
      unconfirmedCompletion: true,
    });

    const result = await mock.run();

    assert.equal(result.success, false);
    assert.equal(result.processed, 0);
    assert.equal(result.unconfirmed, 1);
  }
);

await test(
  "Restsperre verhindert Erfolgsbestaetigung",
  async () => {
    const mock = createMock({
      remainingLock: true,
    });

    const result = await mock.run();

    assert.equal(result.processed, 0);
    assert.equal(result.unconfirmed, 1);
  }
);

await test(
  "Ergebnis enthaelt keinen Verarbeitungstoken",
  async () => {
    const result = await createMock().run();

    assert.equal(
      JSON.stringify(result).includes(token),
      false
    );
  }
);

console.log("");
console.log(
  `Alle ${passed} Stripe-Wiederholungsverarbeitungspruefungen bestanden.`
);
