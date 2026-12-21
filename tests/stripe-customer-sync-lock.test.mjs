import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  acquireStripeCustomerSyncLock,
  verifyStripeCustomerSyncLock,
  releaseStripeCustomerSyncLock,
  completeStripeEventAndReleaseLock,
} from "../app/services/stripe-customer-sync-lock.server.js";

const identity = {
  shop: "0yr6cb-b4.myshopify.com",
  customerId: "gid://shopify/Customer/100001",
  eventId: "evt_100001",
  stripeSubscriptionId: "sub_100001",
  processingToken: randomUUID(),
};

const secondIdentity = {
  ...identity,
  eventId: "evt_100002",
  stripeSubscriptionId: "sub_100002",
  processingToken: randomUUID(),
};

const otherCustomer =
  "gid://shopify/Customer/100002";

let passed = 0;

async function test(name, operation) {
  await operation();

  passed++;

  console.log(
    `OK ${String(passed).padStart(2, "0")}: ${name}`
  );
}

function matches(record, where) {
  if (!record) {
    return false;
  }

  return Object.entries(where).every(
    ([key, value]) => {
      if (key === "OR") {
        return value.some(
          (entry) => matches(record, entry)
        );
      }

      return record[key] === value;
    }
  );
}

function createEvent(options) {
  return {
    eventId: options.eventId,
    stripeSubscriptionId:
      options.stripeSubscriptionId,
    status: "processing",
    processingToken:
      options.processingToken,
    customerId: null,
    processedAt: null,
    lastError: null,
  };
}

function createDatabase({
  eventOverrides = {},
  bindingFailure = false,
  lockFailure = false,
  commitFailure = false,
  deleteFailure = false,
} = {}) {
  let state = {
    events: new Map([
      [
        identity.eventId,
        {
          ...createEvent(identity),
          ...eventOverrides,
        },
      ],
      [
        secondIdentity.eventId,
        createEvent(secondIdentity),
      ],
    ]),

    locks: new Map(),
  };

  const calls = {
    transactions: 0,
    commits: 0,
    rollbacks: 0,
    updates: 0,
    creates: 0,
    deletes: 0,
  };

  function models(working) {
    return {
      stripeWebhookEvent: {
        async findUnique({ where }) {
          return structuredClone(
            working.events.get(where.eventId) ??
              null
          );
        },

        async updateMany({ where, data }) {
          calls.updates++;

          if (bindingFailure) {
            throw new Error("EVENT_UPDATE_FAILED");
          }

          let count = 0;

          for (
            const record of working.events.values()
          ) {
            if (matches(record, where)) {
              Object.assign(
                record,
                structuredClone(data)
              );

              count++;
            }
          }

          return { count };
        },
      },

      stripeCustomerSyncLock: {
        async create({ data }) {
          calls.creates++;

          if (lockFailure) {
            throw new Error("LOCK_CREATE_FAILED");
          }

          const conflict =
            [...working.locks.values()].some(
              (lock) =>
                lock.customerId === data.customerId ||
                lock.eventId === data.eventId ||
                lock.processingToken ===
                  data.processingToken
            );

          if (conflict) {
            throw Object.assign(
              new Error("UNIQUE_CONFLICT"),
              { code: "P2002" }
            );
          }

          working.locks.set(
            data.customerId,
            structuredClone(data)
          );

          return {
            customerId: data.customerId,
          };
        },

        async findUnique({ where }) {
          return structuredClone(
            working.locks.get(where.customerId) ??
              null
          );
        },

        async deleteMany({ where }) {
          calls.deletes++;

          if (deleteFailure) {
            throw new Error("LOCK_DELETE_FAILED");
          }

          const lock =
            working.locks.get(where.customerId);

          if (!matches(lock, where)) {
            return { count: 0 };
          }

          working.locks.delete(where.customerId);

          return { count: 1 };
        },
      },
    };
  }

  // Serialize simulated transactions.
  // This is not a real PostgreSQL concurrency test.

  let queue = Promise.resolve();

  const db = {
    get stripeWebhookEvent() {
      return models(state).stripeWebhookEvent;
    },

    get stripeCustomerSyncLock() {
      return models(state).stripeCustomerSyncLock;
    },

    $transaction(operation) {
      const execution = queue.then(async () => {
        calls.transactions++;

        const working =
          structuredClone(state);

        try {
          const result =
            await operation(models(working));

          if (commitFailure) {
            throw new Error("COMMIT_FAILED");
          }

          state = working;
          calls.commits++;

          return result;
        } catch (error) {
          calls.rollbacks++;
          throw error;
        }
      });

      queue = execution.catch(() => {});

      return execution;
    },
  };

  return {
    db,
    calls,

    snapshot() {
      return structuredClone(state);
    },

    event(options = identity) {
      return structuredClone(
        state.events.get(options.eventId)
      );
    },

    lockCount() {
      return state.locks.size;
    },

    acquire(options = identity) {
      return acquireStripeCustomerSyncLock(
        db,
        options
      );
    },
  };
}

async function setup(options = {}) {
  const mock = createDatabase(options);

  const result = await mock.acquire();

  assert.equal(result.acquired, true);

  return mock;
}

async function expectRollback(
  mock,
  errorPattern,
  options = identity
) {
  const before = mock.snapshot();

  await assert.rejects(
    () => mock.acquire(options),
    errorPattern
  );

  assert.deepEqual(
    mock.snapshot(),
    before
  );
}

await test(
  "Kundensperre erfolgreich erstellt",
  async () => {
    const mock = await setup();

    assert.equal(mock.lockCount(), 1);
  }
);

await test(
  "Kunden-ID bereits beim Sperrerwerb gespeichert",
  async () => {
    const mock = await setup();

    assert.equal(
      mock.event().customerId,
      identity.customerId
    );
  }
);

await test(
  "Kundenbindung und Sperre in einer Transaktion",
  async () => {
    const mock = await setup();

    assert.equal(mock.calls.transactions, 1);
    assert.equal(mock.calls.commits, 1);
    assert.equal(mock.calls.updates, 1);
    assert.equal(mock.calls.creates, 1);
  }
);

await test(
  "Eigentuemer der Sperre erkannt",
  async () => {
    const mock = await setup();

    assert.equal(
      await verifyStripeCustomerSyncLock(
        mock.db,
        identity
      ),
      true
    );
  }
);

await test(
  "Identische bestehende Kundenbindung akzeptiert",
  async () => {
    const mock = await setup({
      eventOverrides: {
        customerId: identity.customerId,
      },
    });

    assert.equal(mock.lockCount(), 1);
  }
);

await test(
  "Widerspruechliche Kundenbindung abgelehnt",
  async () => {
    const mock = createDatabase({
      eventOverrides: {
        customerId: otherCustomer,
      },
    });

    await expectRollback(
      mock,
      /EVENT_CUSTOMER_BINDING_CONFLICT/
    );

    assert.equal(mock.calls.creates, 0);
  }
);

await test(
  "Abweichende Abonnement-ID abgelehnt",
  async () => {
    const mock = createDatabase();

    await expectRollback(
      mock,
      /EVENT_CUSTOMER_BINDING_CONFLICT/,
      {
        ...identity,
        stripeSubscriptionId: "sub_other",
      }
    );
  }
);

await test(
  "Fehlende Abonnement-ID abgelehnt",
  async () => {
    const mock = createDatabase();

    await assert.rejects(
      () => mock.acquire({
        ...identity,
        stripeSubscriptionId: null,
      }),
      /SUBSCRIPTION_UNRESOLVED/
    );

    assert.equal(mock.calls.transactions, 0);
  }
);

await test(
  "Ungueltige Abonnement-ID abgelehnt",
  async () => {
    const mock = createDatabase();

    await assert.rejects(
      () => mock.acquire({
        ...identity,
        stripeSubscriptionId: "invalid",
      }),
      /SUBSCRIPTION_UNRESOLVED/
    );
  }
);

await test(
  "Fremder Shop abgelehnt",
  async () => {
    const mock = createDatabase();

    await assert.rejects(
      () => mock.acquire({
        ...identity,
        shop: "other-shop.myshopify.com",
      }),
      /INVALID_MARKTBLATT_SHOP/
    );

    assert.equal(mock.calls.transactions, 0);
  }
);

await test(
  "Ungueltige Kunden-ID abgelehnt",
  async () => {
    const mock = createDatabase();

    await assert.rejects(
      () => mock.acquire({
        ...identity,
        customerId: "invalid",
      }),
      /INVALID_CUSTOMER_ID/
    );
  }
);

await test(
  "Ungueltige Ereignis-ID abgelehnt",
  async () => {
    const mock = createDatabase();

    await assert.rejects(
      () => mock.acquire({
        ...identity,
        eventId: "invalid",
      }),
      /INVALID_STRIPE_EVENT/
    );
  }
);

await test(
  "Ungueltiger Verarbeitungstoken abgelehnt",
  async () => {
    const mock = createDatabase();

    await assert.rejects(
      () => mock.acquire({
        ...identity,
        processingToken: "invalid",
      }),
      /INVALID_PROCESSING_TOKEN/
    );
  }
);

await test(
  "Abweichender Ereignistoken blockiert Kundenbindung",
  async () => {
    const mock = createDatabase();

    await expectRollback(
      mock,
      /EVENT_CUSTOMER_BINDING_CONFLICT/,
      {
        ...identity,
        processingToken: randomUUID(),
      }
    );
  }
);

await test(
  "Nicht reservierte Ereignisse abgelehnt",
  async () => {
    for (
      const status of [
        "received",
        "failed",
        "processed",
      ]
    ) {
      const mock = createDatabase({
        eventOverrides: { status },
      });

      await expectRollback(
        mock,
        /EVENT_CUSTOMER_BINDING_CONFLICT/
      );
    }
  }
);

await test(
  "Unbekanntes Ereignis abgelehnt",
  async () => {
    const mock = createDatabase();

    await expectRollback(
      mock,
      /EVENT_CUSTOMER_BINDING_CONFLICT/,
      {
        ...identity,
        eventId: "evt_unknown",
      }
    );
  }
);

await test(
  "Zweites Ereignis desselben Kunden blockiert",
  async () => {
    const mock = await setup();

    const result =
      await mock.acquire(secondIdentity);

    assert.equal(result.acquired, false);

    assert.equal(
      result.reason,
      "CUSTOMER_SYNC_LOCK_BUSY"
    );

    assert.equal(mock.lockCount(), 1);
  }
);

await test(
  "Belegte Sperre setzt zweite Kundenbindung zurueck",
  async () => {
    const mock = await setup();

    const before = mock.snapshot();

    await mock.acquire(secondIdentity);

    assert.deepEqual(
      mock.snapshot(),
      before
    );

    assert.equal(
      mock.event(secondIdentity).customerId,
      null
    );

    assert.equal(mock.calls.rollbacks, 1);
  }
);

await test(
  "Unterschiedliche Kunden erhalten eigene Sperren",
  async () => {
    const mock = await setup();

    const result = await mock.acquire({
      ...secondIdentity,
      customerId: otherCustomer,
    });

    assert.equal(result.acquired, true);
    assert.equal(mock.lockCount(), 2);
  }
);

await test(
  "Doppelte Sperrerstellung blockiert",
  async () => {
    const mock = await setup();

    const result = await mock.acquire();

    assert.equal(result.acquired, false);
    assert.equal(mock.lockCount(), 1);
  }
);

await test(
  "Parallele simulierte Sperranfragen korrekt behandelt",
  async () => {
    const mock = createDatabase();

    const results = await Promise.all([
      mock.acquire(identity),
      mock.acquire(secondIdentity),
    ]);

    assert.equal(
      results.filter(
        (result) => result.acquired
      ).length,
      1
    );

    assert.equal(mock.lockCount(), 1);
  }
);

await test(
  "Fehler bei Kundenbindung verhindert Sperrerstellung",
  async () => {
    const mock = createDatabase({
      bindingFailure: true,
    });

    await expectRollback(
      mock,
      /EVENT_UPDATE_FAILED/
    );

    assert.equal(mock.calls.creates, 0);
  }
);

await test(
  "Fehler bei Sperrerstellung setzt Kundenbindung zurueck",
  async () => {
    const mock = createDatabase({
      lockFailure: true,
    });

    await expectRollback(
      mock,
      /LOCK_CREATE_FAILED/
    );

    assert.equal(
      mock.event().customerId,
      null
    );
  }
);

await test(
  "Simulierter Abbruch vor Commit setzt alles zurueck",
  async () => {
    const mock = createDatabase({
      commitFailure: true,
    });

    await expectRollback(
      mock,
      /COMMIT_FAILED/
    );

    assert.equal(mock.lockCount(), 0);
    assert.equal(mock.calls.rollbacks, 1);
  }
);

await test(
  "Fehlende Kundensperre erkannt",
  async () => {
    const mock = createDatabase();

    assert.equal(
      await verifyStripeCustomerSyncLock(
        mock.db,
        identity
      ),
      false
    );
  }
);

await test(
  "Fremder Sperrtoken abgelehnt",
  async () => {
    const mock = await setup();

    assert.equal(
      await verifyStripeCustomerSyncLock(
        mock.db,
        {
          ...identity,
          processingToken: randomUUID(),
        }
      ),
      false
    );
  }
);

await test(
  "Laufendes Ereignis darf Sperre nicht freigeben",
  async () => {
    const mock = await setup();

    await assert.rejects(
      () => releaseStripeCustomerSyncLock(
        mock.db,
        identity
      ),
      /LOCK_RELEASE_NOT_PERMITTED/
    );

    assert.equal(mock.lockCount(), 1);
  }
);

await test(
  "Atomarer Abschluss mit gebundener Kunden-ID",
  async () => {
    const mock = await setup();

    const result =
      await completeStripeEventAndReleaseLock(
        mock.db,
        identity
      );

    assert.equal(result.success, true);
    assert.equal(mock.lockCount(), 0);
    assert.equal(
      mock.event().status,
      "processed"
    );

    assert.equal(
      mock.event().customerId,
      identity.customerId
    );
  }
);

await test(
  "Fehler beim atomaren Abschluss behaelt Sperre",
  async () => {
    const mock = await setup({
      deleteFailure: true,
    });

    const before = mock.snapshot();

    await assert.rejects(
      () => completeStripeEventAndReleaseLock(
        mock.db,
        identity
      ),
      /LOCK_DELETE_FAILED/
    );

    assert.deepEqual(
      mock.snapshot(),
      before
    );
  }
);

await test(
  "Nach Abschluss kann zweites Ereignis Sperre erwerben",
  async () => {
    const mock = await setup();

    await completeStripeEventAndReleaseLock(
      mock.db,
      identity
    );

    const result =
      await mock.acquire(secondIdentity);

    assert.equal(result.acquired, true);
    assert.equal(mock.lockCount(), 1);

    assert.equal(
      mock.event(secondIdentity).customerId,
      identity.customerId
    );
  }
);

await test(
  "Abgeschlossenes Ereignis kann nicht erneut sperren",
  async () => {
    const mock = await setup();

    await completeStripeEventAndReleaseLock(
      mock.db,
      identity
    );

    await expectRollback(
      mock,
      /EVENT_CUSTOMER_BINDING_CONFLICT/
    );
  }
);

await test(
  "Fehlende Datenbankverbindung abgelehnt",
  async () => {
    await assert.rejects(
      () => acquireStripeCustomerSyncLock(
        null,
        identity
      ),
      /DATABASE_REQUIRED/
    );
  }
);

// FINAL_LOCK_SECURITY_TESTS

function overrideEventRead(mock, overrides) {
  return {
    stripeCustomerSyncLock:
      mock.db.stripeCustomerSyncLock,

    stripeWebhookEvent: {
      async findUnique(query) {
        const record =
          await mock.db.stripeWebhookEvent.findUnique(
            query
          );

        return {
          ...record,
          ...overrides,
        };
      },
    },
  };
}

await test(
  "Sperrpruefung ohne Kundenbindung abgelehnt",
  async () => {
    const mock = await setup();

    const db = overrideEventRead(
      mock,
      { customerId: null }
    );

    await assert.rejects(
      () => verifyStripeCustomerSyncLock(
        db,
        identity
      ),
      /EVENT_CLAIM_CONFLICT/
    );
  }
);

await test(
  "Sperrpruefung mit fremder Kundenbindung abgelehnt",
  async () => {
    const mock = await setup();

    const db = overrideEventRead(
      mock,
      { customerId: otherCustomer }
    );

    await assert.rejects(
      () => verifyStripeCustomerSyncLock(
        db,
        identity
      ),
      /EVENT_CLAIM_CONFLICT/
    );
  }
);

await test(
  "Abweichende Abonnement-ID bei Sperrpruefung abgelehnt",
  async () => {
    const mock = await setup();

    await assert.rejects(
      () => verifyStripeCustomerSyncLock(
        mock.db,
        {
          ...identity,
          stripeSubscriptionId: "sub_other",
        }
      ),
      /EVENT_CLAIM_CONFLICT/
    );
  }
);

await test(
  "Fehlende Abonnement-ID bei Sperrpruefung abgelehnt",
  async () => {
    const mock = await setup();

    await assert.rejects(
      () => verifyStripeCustomerSyncLock(
        mock.db,
        {
          ...identity,
          stripeSubscriptionId: null,
        }
      ),
      /SUBSCRIPTION_UNRESOLVED/
    );
  }
);

await test(
  "Ungueltige Abonnement-ID bei Sperrpruefung abgelehnt",
  async () => {
    const mock = await setup();

    await assert.rejects(
      () => verifyStripeCustomerSyncLock(
        mock.db,
        {
          ...identity,
          stripeSubscriptionId: "invalid",
        }
      ),
      /SUBSCRIPTION_UNRESOLVED/
    );
  }
);

await test(
  "Verlorene Ereignisreservierung erkannt",
  async () => {
    const mock = await setup();

    const db = overrideEventRead(
      mock,
      {
        status: "failed",
        processingToken: null,
      }
    );

    await assert.rejects(
      () => verifyStripeCustomerSyncLock(
        db,
        identity
      ),
      /EVENT_CLAIM_CONFLICT/
    );
  }
);

await test(
  "Geaenderter Ereignistoken blockiert Sperrpruefung",
  async () => {
    const mock = await setup();

    const db = overrideEventRead(
      mock,
      { processingToken: randomUUID() }
    );

    await assert.rejects(
      () => verifyStripeCustomerSyncLock(
        db,
        identity
      ),
      /EVENT_CLAIM_CONFLICT/
    );
  }
);

async function expectCompletionBindingConflict(
  customerId
) {
  const mock = await setup();

  await mock.db.$transaction(
    async (tx) => {
      const result =
        await tx.stripeWebhookEvent.updateMany({
          where: {
            eventId: identity.eventId,
          },

          data: {
            customerId,
          },
        });

      assert.equal(result.count, 1);
    }
  );

  const before = mock.snapshot();

  await assert.rejects(
    () => completeStripeEventAndReleaseLock(
      mock.db,
      identity
    ),
    /EVENT_COMPLETION_CONFLICT/
  );

  assert.deepEqual(mock.snapshot(), before);
  assert.equal(mock.lockCount(), 1);
  assert.equal(mock.event().status, "processing");
}

await test(
  "Ereignisabschluss ohne Kundenbindung blockiert",
  async () => {
    await expectCompletionBindingConflict(null);
  }
);

await test(
  "Ereignisabschluss mit fremder Kundenbindung blockiert",
  async () => {
    await expectCompletionBindingConflict(
      otherCustomer
    );
  }
);

await test(
  "Fehlerhafte Sperrpruefung veraendert keine Daten",
  async () => {
    const mock = await setup();

    const before = mock.snapshot();

    await assert.rejects(
      () => verifyStripeCustomerSyncLock(
        mock.db,
        {
          ...identity,
          stripeSubscriptionId: "sub_other",
        }
      ),
      /EVENT_CLAIM_CONFLICT/
    );

    assert.deepEqual(mock.snapshot(), before);
    assert.equal(mock.lockCount(), 1);
  }
);

// ATOMIC_FAILURE_RELEASE_TESTS

const {
  failStripeEventBeforeWriteAndReleaseLock,
} = await import(
  "../app/services/stripe-customer-sync-lock.server.js"
);

await test(
  "Atomare Fehlerfreigabe erfolgreich",
  async () => {
    const mock = await setup();

    const result =
      await failStripeEventBeforeWriteAndReleaseLock(
        mock.db,
        {
          ...identity,
          errorCode: "STRIPE_API_FAILED",
        }
      );

    assert.equal(result.success, true);
    assert.equal(result.failed, true);
    assert.equal(result.released, true);
    assert.equal(mock.lockCount(), 0);

    const event = mock.event();

    assert.equal(event.status, "failed");
    assert.equal(event.customerId, null);
    assert.equal(event.processingToken, null);
    assert.equal(event.processingStartedAt, null);
    assert.equal(event.processedAt, null);
    assert.equal(event.lastError, "STRIPE_API_FAILED");
    assert.equal(
      event.stripeSubscriptionId,
      identity.stripeSubscriptionId
    );
  }
);

await test(
  "Fehlerfreigabe belaesst Versuchsanzahl unveraendert",
  async () => {
    const mock = await setup();

    const before = mock.event().attempts;

    await failStripeEventBeforeWriteAndReleaseLock(
      mock.db,
      identity
    );

    assert.equal(mock.event().attempts, before);
  }
);

await test(
  "Unbekannter Fehlercode wird bereinigt",
  async () => {
    const mock = await setup();

    await failStripeEventBeforeWriteAndReleaseLock(
      mock.db,
      {
        ...identity,
        errorCode: "UNSAFE_ERROR_DETAILS",
      }
    );

    assert.equal(
      mock.event().lastError,
      "PROCESSING_FAILED"
    );
  }
);

const failureCases = [
  [
    "Fehlerfreigabe mit fremdem Abonnement blockiert",
    { stripeSubscriptionId: "sub_other" },
    /EVENT_FAILURE_CONFLICT/,
  ],
  [
    "Fehlerfreigabe ohne Abonnement blockiert",
    { stripeSubscriptionId: null },
    /SUBSCRIPTION_UNRESOLVED/,
  ],
  [
    "Fehlerfreigabe mit ungueltigem Abonnement blockiert",
    { stripeSubscriptionId: "invalid" },
    /SUBSCRIPTION_UNRESOLVED/,
  ],
  [
    "Fehlerfreigabe mit fremdem Token blockiert",
    { processingToken: randomUUID() },
    /CUSTOMER_SYNC_LOCK_CONFLICT/,
  ],
  [
    "Fehlerfreigabe mit fremdem Kunden blockiert",
    { customerId: "gid://shopify/Customer/999999" },
    /CUSTOMER_SYNC_LOCK_CONFLICT/,
  ],
  [
    "Fehlerfreigabe mit fremdem Ereignis blockiert",
    { eventId: "evt_other" },
    /CUSTOMER_SYNC_LOCK_CONFLICT/,
  ],
  [
    "Fehlerfreigabe fuer fremden Shop blockiert",
    { shop: "foreign.example" },
    /INVALID_MARKTBLATT_SHOP/,
  ],
];

for (const [name, overrides, pattern] of failureCases) {
  await test(name, async () => {
    const mock = await setup();
    const before = mock.snapshot();

    await assert.rejects(
      () => failStripeEventBeforeWriteAndReleaseLock(
        mock.db,
        { ...identity, ...overrides }
      ),
      pattern
    );

    assert.deepEqual(mock.snapshot(), before);
    assert.equal(mock.lockCount(), 1);
  });
}

await test(
  "Fehlerfreigabe ohne Sperre blockiert",
  async () => {
    const mock = createDatabase();
    const before = mock.snapshot();

    await assert.rejects(
      () => failStripeEventBeforeWriteAndReleaseLock(
        mock.db,
        identity
      ),
      /CUSTOMER_SYNC_LOCK_CONFLICT/
    );

    assert.deepEqual(mock.snapshot(), before);
  }
);

await test(
  "Fehler beim Loeschen setzt Fehlerfreigabe zurueck",
  async () => {
    const mock = createDatabase({
      deleteFailure: true,
    });

    await mock.acquire();

    const before = mock.snapshot();

    await assert.rejects(
      () => failStripeEventBeforeWriteAndReleaseLock(
        mock.db,
        identity
      )
    );

    assert.deepEqual(mock.snapshot(), before);
    assert.equal(mock.lockCount(), 1);
    assert.equal(mock.event().status, "processing");
  }
);

await test(
  "Simulierter Commit-Fehler setzt Fehlerfreigabe zurueck",
  async () => {
    const mock = await setup();
    const before = mock.snapshot();

    const failingDb = {
      async $transaction(operation) {
        return mock.db.$transaction(async (tx) => {
          await operation(tx);
          throw new Error("SIMULATED_COMMIT_FAILURE");
        });
      },
    };

    await assert.rejects(
      () => failStripeEventBeforeWriteAndReleaseLock(
        failingDb,
        identity
      ),
      /SIMULATED_COMMIT_FAILURE/
    );

    assert.deepEqual(mock.snapshot(), before);
    assert.equal(mock.lockCount(), 1);
  }
);

await test(
  "Abweichendes Abonnement blockiert erfolgreichen Abschluss",
  async () => {
    const mock = await setup();
    const before = mock.snapshot();

    await assert.rejects(
      () => completeStripeEventAndReleaseLock(
        mock.db,
        {
          ...identity,
          stripeSubscriptionId: "sub_other",
        }
      ),
      /EVENT_COMPLETION_CONFLICT/
    );

    assert.deepEqual(mock.snapshot(), before);
    assert.equal(mock.lockCount(), 1);
  }
);

await test(
  "Fehlendes Abonnement blockiert erfolgreichen Abschluss",
  async () => {
    const mock = await setup();
    const before = mock.snapshot();

    await assert.rejects(
      () => completeStripeEventAndReleaseLock(
        mock.db,
        {
          ...identity,
          stripeSubscriptionId: null,
        }
      ),
      /SUBSCRIPTION_UNRESOLVED/
    );

    assert.deepEqual(mock.snapshot(), before);
  }
);

await test(
  "Wiederholte Fehlerfreigabe wird blockiert",
  async () => {
    const mock = await setup();

    await failStripeEventBeforeWriteAndReleaseLock(
      mock.db,
      identity
    );

    const before = mock.snapshot();

    await assert.rejects(
      () => failStripeEventBeforeWriteAndReleaseLock(
        mock.db,
        identity
      ),
      /CUSTOMER_SYNC_LOCK_CONFLICT/
    );

    assert.deepEqual(mock.snapshot(), before);
  }
);

console.log("");
console.log(
  `Alle ${passed} Stripe-Kundenbindungspruefungen bestanden.`
);
