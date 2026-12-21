import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  failStripeWebhookEvent,
} from "../app/services/stripe-webhook-events.server.js";

const now = Date.now();

const eventId = "evt_100001";

const customerId =
  "gid://shopify/Customer/100001";

const processingToken = randomUUID();

let passed = 0;

async function test(name, operation) {
  await operation();

  passed++;

  console.log(
    `OK ${String(passed).padStart(2, "0")}: ${name}`
  );
}

function matches(record, where) {
  return Object.entries(where).every(
    ([key, condition]) => {
      if (key === "OR") {
        return condition.some(
          (entry) => matches(record, entry)
        );
      }

      const value = record[key];

      if (
        condition !== null &&
        typeof condition === "object"
      ) {
        if ("lt" in condition) {
          return value < condition.lt;
        }

        if ("lte" in condition) {
          return value != null &&
            value <= condition.lte;
        }

        throw new Error(
          "UNKNOWN_QUERY_CONDITION"
        );
      }

      return value === condition;
    }
  );
}

function createDatabase(overrides = {}, lockOptions = {}) {
  const record = {
    eventId,
    stripeSubscriptionId: "sub_100001",
    status: "received",
    customerId: null,
    processingToken: null,
    processingStartedAt: null,
    processedAt: null,
    attempts: 0,
    lastError: null,
    updatedAt: new Date(now - 600000),

    ...overrides,
  };

  const calls = [];

  const db = {
    stripeCustomerSyncLock: {
      async findUnique({ where }) {
        if (lockOptions.readFailure) {
          throw new Error("LOCK_READ_FAILED");
        }

        return lockOptions.lock?.eventId === where.eventId
          ? structuredClone(lockOptions.lock)
          : null;
      },
    },

    async $transaction(operation, options) {
      assert.equal(
        options.isolationLevel,
        "Serializable"
      );

      const before = structuredClone(record);

      try {
        const result = await operation(db);

        if (lockOptions.commitFailure) {
          throw new Error("SIMULATED_COMMIT_FAILURE");
        }

        return result;
      } catch (error) {
        for (const key of Object.keys(record)) {
          delete record[key];
        }

        Object.assign(record, before);
        throw error;
      }
    },
    stripeWebhookEvent: {
      async updateMany({ where, data }) {
        calls.push(
          structuredClone({ where, data })
        );

        if (!matches(record, where)) {
          return { count: 0 };
        }

        for (
          const [key, value] of
            Object.entries(data)
        ) {
          if (
            value &&
            typeof value === "object" &&
            "increment" in value
          ) {
            record[key] += value.increment;
          } else {
            record[key] =
              structuredClone(value);
          }
        }

        record.updatedAt = new Date(now);

        return { count: 1 };
      },
    },
  };

  return {
    db,
    calls,

    snapshot() {
      return structuredClone(record);
    },

    claim() {
      return claimStripeWebhookEvent(
        db,
        eventId,
        { now }
      );
    },

    complete(options = {}) {
      return completeStripeWebhookEvent(
        db,
        {
          eventId,
          processingToken,
          ...options,
        }
      );
    },

    fail(options = {}) {
      return failStripeWebhookEvent(
        db,
        {
          eventId,
          processingToken,
          ...options,
        }
      );
    },
  };
}

function processingDatabase(overrides = {}, lockOptions = {}) {
  return createDatabase({
    status: "processing",
    processingToken,
    processingStartedAt: new Date(now),
    attempts: 1,

    ...overrides,
  }, lockOptions);
}

async function expectClaimBlocked(mock) {
  const before = mock.snapshot();

  assert.equal(await mock.claim(), null);

  assert.deepEqual(
    mock.snapshot(),
    before
  );
}

async function expectOperationBlocked(
  mock,
  operation,
  errorPattern
) {
  const before = mock.snapshot();

  await assert.rejects(
    operation,
    errorPattern
  );

  assert.deepEqual(
    mock.snapshot(),
    before
  );
}

await test(
  "Neues Ereignis ohne Kundenbindung reserviert",
  async () => {
    const mock = createDatabase();

    assert.ok(await mock.claim());

    assert.equal(
      mock.snapshot().status,
      "processing"
    );

    assert.equal(
      mock.snapshot().attempts,
      1
    );
  }
);

await test(
  "Neues Ereignis mit Kundenbindung blockiert",
  async () => {
    const mock = createDatabase({
      customerId,
    });

    await expectClaimBlocked(mock);
  }
);

await test(
  "Fehlgeschlagenes Ereignis ohne Kundenbindung erneut reserviert",
  async () => {
    const mock = createDatabase({
      status: "failed",
      attempts: 1,
    });

    assert.ok(await mock.claim());

    assert.equal(
      mock.snapshot().attempts,
      2
    );
  }
);

await test(
  "Fehlgeschlagenes Ereignis mit Kundenbindung blockiert",
  async () => {
    const mock = createDatabase({
      status: "failed",
      customerId,
      attempts: 1,
    });

    await expectClaimBlocked(mock);
  }
);

await test(
  "Vorhandener Verarbeitungstoken blockiert Reservierung",
  async () => {
    const mock = createDatabase({
      processingToken,
    });

    await expectClaimBlocked(mock);
  }
);

await test(
  "Laufendes Ereignis nicht erneut reserviert",
  async () => {
    const mock = processingDatabase();

    await expectClaimBlocked(mock);
  }
);

await test(
  "Abgeschlossenes Ereignis nicht erneut reserviert",
  async () => {
    const mock = createDatabase({
      status: "processed",
    });

    await expectClaimBlocked(mock);
  }
);

await test(
  "Wiederholung vor Ablauf von fuenf Minuten blockiert",
  async () => {
    const mock = createDatabase({
      status: "failed",
      attempts: 1,
      updatedAt: new Date(now - 299999),
    });

    await expectClaimBlocked(mock);
  }
);

await test(
  "Wiederholung nach genau fuenf Minuten erlaubt",
  async () => {
    const mock = createDatabase({
      status: "failed",
      attempts: 1,
      updatedAt: new Date(now - 300000),
    });

    assert.ok(await mock.claim());
  }
);

await test(
  "Zehnter Versuch ohne Kundenbindung erlaubt",
  async () => {
    const mock = createDatabase({
      status: "failed",
      attempts: 9,
    });

    assert.ok(await mock.claim());

    assert.equal(
      mock.snapshot().attempts,
      10
    );
  }
);

await test(
  "Elfter Versuch weiterhin blockiert",
  async () => {
    const mock = createDatabase({
      status: "failed",
      attempts: 10,
    });

    await expectClaimBlocked(mock);
  }
);

await test(
  "Allgemeiner Abschluss ohne Kundenbindung erlaubt",
  async () => {
    const mock = processingDatabase();

    assert.equal(
      await mock.complete(),
      true
    );

    assert.equal(
      mock.snapshot().status,
      "processed"
    );

    assert.equal(
      mock.snapshot().processingToken,
      null
    );
  }
);

await test(
  "Allgemeiner Abschluss mit Kundenbindung blockiert",
  async () => {
    const mock = processingDatabase({
      customerId,
    });

    await expectOperationBlocked(
      mock,
      () => mock.complete(),
      /EVENT_COMPLETION_CONFLICT/
    );
  }
);

await test(
  "Identische Kunden-ID umgeht Abschlussschutz nicht",
  async () => {
    const mock = processingDatabase({
      customerId,
    });

    await expectOperationBlocked(
      mock,
      () => mock.complete({ customerId }),
      /EVENT_COMPLETION_CONFLICT/
    );
  }
);

await test(
  "Fremder Verarbeitungstoken blockiert Abschluss",
  async () => {
    const mock = processingDatabase();

    await expectOperationBlocked(
      mock,
      () => mock.complete({
        processingToken: randomUUID(),
      }),
      /EVENT_COMPLETION_CONFLICT/
    );
  }
);

await test(
  "Allgemeine Fehlerbehandlung ohne Kundenbindung erlaubt",
  async () => {
    const mock = processingDatabase();

    assert.equal(
      await mock.fail({
        errorCode: "STRIPE_API_FAILED",
      }),
      true
    );

    assert.equal(
      mock.snapshot().status,
      "failed"
    );

    assert.equal(
      mock.snapshot().processingToken,
      null
    );
  }
);

await test(
  "Allgemeine Fehlerbehandlung mit Kundenbindung blockiert",
  async () => {
    const mock = processingDatabase({
      customerId,
    });

    await expectOperationBlocked(
      mock,
      () => mock.fail(),
      /EVENT_FAILURE_CONFLICT/
    );
  }
);

await test(
  "Gebundenes Ereignis behaelt Verarbeitungstoken",
  async () => {
    const mock = processingDatabase({
      customerId,
    });

    await assert.rejects(
      () => mock.fail(),
      /EVENT_FAILURE_CONFLICT/
    );

    assert.equal(
      mock.snapshot().processingToken,
      processingToken
    );

    assert.equal(
      mock.snapshot().status,
      "processing"
    );
  }
);

await test(
  "Fremder Verarbeitungstoken blockiert Fehlerbehandlung",
  async () => {
    const mock = processingDatabase();

    await expectOperationBlocked(
      mock,
      () => mock.fail({
        processingToken: randomUUID(),
      }),
      /EVENT_FAILURE_CONFLICT/
    );
  }
);

await test(
  "Unbekannter Fehlercode weiterhin bereinigt",
  async () => {
    const mock = processingDatabase();

    await mock.fail({
      errorCode: "UNSAFE_ERROR_DETAILS",
    });

    assert.equal(
      mock.snapshot().lastError,
      "PROCESSING_FAILED"
    );
  }
);

await test(
  "Abgeschlossenes Ereignis vor Fehlerstatus geschuetzt",
  async () => {
    const mock = createDatabase({
      status: "processed",
      customerId,
    });

    await expectOperationBlocked(
      mock,
      () => mock.fail(),
      /EVENT_FAILURE_CONFLICT/
    );
  }
);

await test(
  "Alle drei Funktionen verlangen fehlende Kundenbindung",
  async () => {
    const claimMock = createDatabase();

    await claimMock.claim();

    const completeMock = processingDatabase();

    await completeMock.complete();

    const failMock = processingDatabase();

    await failMock.fail();

    for (
      const mock of [
        claimMock,
        completeMock,
        failMock,
      ]
    ) {
      assert.equal(mock.calls.length, 1);

      assert.equal(
        mock.calls[0].where.customerId,
        null
      );
    }
  }
);

const remainingLock = {
  eventId,
  customerId,
  processingToken,
};

await test(
  "Restsperre verhindert neue Reservierung",
  async () => {
    const mock = createDatabase(
      {},
      { lock: remainingLock }
    );

    await expectClaimBlocked(mock);
    assert.equal(mock.calls.length, 0);
  }
);

await test(
  "Restsperre verhindert Wiederholung",
  async () => {
    const mock = createDatabase(
      { status: "failed", attempts: 1 },
      { lock: remainingLock }
    );

    await expectClaimBlocked(mock);
    assert.equal(mock.calls.length, 0);
  }
);

await test(
  "Restsperre verhindert allgemeinen Abschluss",
  async () => {
    const mock = processingDatabase(
      {},
      { lock: remainingLock }
    );

    await expectOperationBlocked(
      mock,
      () => mock.complete(),
      /EVENT_COMPLETION_CONFLICT/
    );

    assert.equal(mock.calls.length, 0);
  }
);

await test(
  "Restsperre verhindert allgemeine Fehlerfreigabe",
  async () => {
    const mock = processingDatabase(
      {},
      { lock: remainingLock }
    );

    await expectOperationBlocked(
      mock,
      () => mock.fail(),
      /EVENT_FAILURE_CONFLICT/
    );

    assert.equal(mock.calls.length, 0);
  }
);

await test(
  "Fehlerhafte Sperrabfrage verhindert Reservierung",
  async () => {
    const mock = createDatabase(
      {},
      { readFailure: true }
    );

    await expectOperationBlocked(
      mock,
      () => mock.claim(),
      /LOCK_READ_FAILED/
    );
  }
);

await test(
  "Fehlerhafte Sperrabfrage verhindert Abschluss",
  async () => {
    const mock = processingDatabase(
      {},
      { readFailure: true }
    );

    await expectOperationBlocked(
      mock,
      () => mock.complete(),
      /LOCK_READ_FAILED/
    );
  }
);

await test(
  "Fehlerhafte Sperrabfrage verhindert Fehlerfreigabe",
  async () => {
    const mock = processingDatabase(
      {},
      { readFailure: true }
    );

    await expectOperationBlocked(
      mock,
      () => mock.fail(),
      /LOCK_READ_FAILED/
    );
  }
);

await test(
  "Simulierter Transaktionsabbruch setzt Reservierung zurueck",
  async () => {
    const mock = createDatabase(
      {},
      { commitFailure: true }
    );

    await expectOperationBlocked(
      mock,
      () => mock.claim(),
      /SIMULATED_COMMIT_FAILURE/
    );
  }
);

await test(
  "Fremde Ereignissperre verhindert Reservierung nicht",
  async () => {
    const mock = createDatabase(
      {},
      {
        lock: {
          ...remainingLock,
          eventId: "evt_other",
        },
      }
    );

    assert.ok(await mock.claim());
  }
);

console.log("");

console.log(
  `Alle ${passed} Stripe-Ereignisschutzpruefungen bestanden.`
);
