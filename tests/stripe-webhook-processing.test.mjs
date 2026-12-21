import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  prepareLockedStripeWebhookProcessing,
} from "../app/services/stripe-webhook-processing.server.js";

const shop = "0yr6cb-b4.myshopify.com";

const customerId =
  "gid://shopify/Customer/100001";

const stripeSubscriptionId = "sub_100001";

const record = {
  eventId: "evt_100001",
  status: "processing",
  processingToken: randomUUID(),
  stripeSubscriptionId,
  customerId: null,
};

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;

  console.log(
    `OK ${String(passed).padStart(2, "0")}: ${name}`
  );
}

function createMock(options = {}) {
  const calls = [];
  let verifyCount = 0;

  const state = {
    event: {
      ...record,
      ...options.eventOverrides,
    },

    lock: null,
    tagPresent: options.tagPresent ?? false,
  };

  const customer = {
    type: "marktblatt",
    shop,
    customerId,
    stripeSubscriptionId,
    stripeCustomerId: "cus_100001",
    ...options.customerOverrides,
  };

  const decision = {
    shop,
    customerId,
    complete: true,
    tagDecision: "add",
    ...options.decisionOverrides,
  };

  const db = {
    stripeWebhookEvent: {
      async findUnique({ where }) {
        calls.push("readEvent");

        if (where.eventId !== state.event.eventId) {
          return null;
        }

        return structuredClone(state.event);
      },
    },
  };

  const admin = {
    async graphql() {
      throw new Error("UNEXPECTED_REAL_API_CALL");
    },
  };

  const input = {
    db,

    record: {
      ...record,
      ...options.recordOverrides,
    },

    async loadAdmin(requestedShop) {
      calls.push("loadAdmin");

      assert.equal(requestedShop, shop);

      if (options.adminFailure) {
        throw new Error("ADMIN_API_FAILED");
      }

      return admin;
    },
  };

  const dependencies = {
    async resolveCustomer(id) {
      calls.push("resolveCustomer");

      assert.equal(id, stripeSubscriptionId);

      if (options.customerFailure) {
        throw new Error("STRIPE_API_FAILED");
      }

      return customer;
    },

    async acquireLock(database, identity) {
      calls.push("acquireLock");

      assert.equal(database, db);

      assert.deepEqual(identity, {
        shop,
        customerId,
        stripeSubscriptionId,
        eventId: record.eventId,
        processingToken: record.processingToken,
      });

      if (options.lockBusy) {
        return {
          acquired: false,
          reason: "CUSTOMER_SYNC_LOCK_BUSY",
        };
      }

      if (options.acquireFailure) {
        throw new Error("LOCK_ACQUIRE_FAILED");
      }

      state.lock = structuredClone(identity);
      state.event.customerId = customerId;

      return {
        acquired: true,
        customerId,
        eventId: record.eventId,
      };
    },

    async verifyLock(database, identity) {
      calls.push("verifyLock");

      verifyCount++;

      assert.equal(database, db);

      if (options.failVerificationAt === verifyCount) {
        return false;
      }

      if (options.throwVerificationAt === verifyCount) {
        throw new Error("LOCK_VERIFICATION_FAILED");
      }

      assert.deepEqual(state.lock, identity);

      return true;
    },

    async failBeforeWrite(database, identity) {
      calls.push("failBeforeWrite");

      assert.equal(database, db);

      if (options.releaseFailure) {
        throw new Error("RELEASE_UNCONFIRMED");
      }

      assert.ok(state.lock);

      assert.equal(
        state.lock.processingToken,
        identity.processingToken
      );

      state.event.status = "failed";
      state.event.customerId = null;
      state.event.processingToken = null;
      state.lock = null;

      return {
        success: true,
        failed: true,
        released: true,
        eventId: identity.eventId,
        customerId: identity.customerId,
      };
    },
    async resolveDecision(resolvedCustomer) {
      calls.push("resolveDecision");

      assert.equal(
        resolvedCustomer.customerId,
        customerId
      );

      if (options.decisionFailure) {
        throw new Error("STRIPE_API_FAILED");
      }

      return decision;
    },

    async applyTag(args) {
      calls.push("applyTag");

      assert.equal(args.admin, admin);
      assert.equal(args.shop, shop);
      assert.equal(args.customerId, customerId);
      assert.equal(args.complete, true);

      // Every external tag operation must remain read-only.
      assert.equal(args.dryRun, true);

      if (options.tagFailure) {
        throw new Error("ADMIN_API_FAILED");
      }

      return {
        success: true,
        changed: false,
        decision: args.decision,
        tagPresent: state.tagPresent,

        wouldChange:
          state.tagPresent !==
            (args.decision === "add"),

        ...options.tagResultOverrides,
      };
    },
  };

  return {
    calls,
    state,
    input,
    dependencies,

    run() {
      return prepareLockedStripeWebhookProcessing(
        input,
        dependencies
      );
    },
  };
}

function assertNoTagCall(mock) {
  assert.equal(
    mock.calls.includes("applyTag"),
    false
  );
}

function assertLockRetained(mock) {
  assert.ok(mock.state.lock);

  assert.equal(
    mock.state.event.status,
    "processing"
  );

  assert.equal(
    mock.state.event.processingToken,
    record.processingToken
  );

  assert.equal(
    mock.state.event.customerId,
    customerId
  );
}

async function expectBlocked(
  options,
  reason,
  noTagCall = true
) {
  const mock = createMock(options);
  const result = await mock.run();

  assert.equal(result.success, false);
  assert.equal(result.dryRun, true);
  assert.equal(result.changed, false);
  assert.equal(result.reason, reason);
  assert.equal(result.lockAcquired, true);
  assert.equal(result.lockRetained, true);

  assertLockRetained(mock);

  if (noTagCall) {
    assertNoTagCall(mock);
  }
}

await test(
  "Gueltiger Vertrag bereitet Tag-Vergabe vor",
  async () => {
    const mock = createMock();
    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.decision, "add");
    assert.equal(result.wouldChange, true);
    assert.equal(result.tagPresent, false);
    assert.equal(result.changed, false);
    assert.equal(result.dryRun, true);

    assertLockRetained(mock);
  }
);

await test(
  "Bereits vorhandener Tag erfordert keine Aenderung",
  async () => {
    const mock = createMock({
      tagPresent: true,
    });

    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.wouldChange, false);
    assert.equal(result.tagPresent, true);
  }
);

await test(
  "Tag-Entfernung ausschliesslich simuliert",
  async () => {
    const mock = createMock({
      tagPresent: true,

      decisionOverrides: {
        tagDecision: "remove",
      },
    });

    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.decision, "remove");
    assert.equal(result.wouldChange, true);
    assert.equal(result.changed, false);

    assert.equal(mock.state.tagPresent, true);
  }
);

await test(
  "Fehlender Tag erfordert keine Entfernung",
  async () => {
    const mock = createMock({
      decisionOverrides: {
        tagDecision: "remove",
      },
    });

    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.wouldChange, false);
  }
);

await test(
  "Unklarer Vertragsstatus belaesst Tag unveraendert",
  async () => {
    const mock = createMock({
      decisionOverrides: {
        tagDecision: "unchanged",
      },
    });

    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.decision, "unchanged");
    assert.equal(result.wouldChange, false);

    assertNoTagCall(mock);

    assert.equal(
      mock.calls.includes("loadAdmin"),
      false
    );
  }
);

await test(
  "Fremder Shop wird ohne Sperrerwerb ignoriert",
  async () => {
    const mock = createMock({
      customerOverrides: {
        type: "ignored",
      },
    });

    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.ignored, true);
    assert.equal(result.lockAcquired, false);
    assert.equal(mock.state.lock, null);

    assertNoTagCall(mock);
  }
);

await test(
  "Belegte Kundensperre blockiert Verarbeitung",
  async () => {
    const mock = createMock({
      lockBusy: true,
    });

    const result = await mock.run();

    assert.equal(result.success, false);
    assert.equal(result.lockAcquired, false);

    assert.equal(
      result.reason,
      "CUSTOMER_SYNC_LOCK_BUSY"
    );

    assertNoTagCall(mock);

    assert.equal(
      mock.calls.includes("resolveDecision"),
      false
    );
  }
);

const invalidCases = [
  [
    "Ungueltige Ereignis-ID abgelehnt",
    { recordOverrides: { eventId: "invalid" } },
    /INVALID_STRIPE_EVENT/,
  ],
  [
    "Nicht reserviertes Ereignis abgelehnt",
    { recordOverrides: { status: "received" } },
    /EVENT_NOT_CLAIMED/,
  ],
  [
    "Ungueltiger Verarbeitungstoken abgelehnt",
    { recordOverrides: { processingToken: "invalid" } },
    /EVENT_NOT_CLAIMED/,
  ],
  [
    "Fehlende Abonnement-ID abgelehnt",
    { recordOverrides: { stripeSubscriptionId: null } },
    /SUBSCRIPTION_UNRESOLVED/,
  ],
  [
    "Abweichender gespeicherter Token abgelehnt",
    { eventOverrides: { processingToken: randomUUID() } },
    /EVENT_CLAIM_CONFLICT/,
  ],
  [
    "Abweichendes gespeichertes Abonnement abgelehnt",
    { eventOverrides: { stripeSubscriptionId: "sub_other" } },
    /EVENT_CLAIM_CONFLICT/,
  ],
  [
    "Bereits gebundenes Ereignis abgelehnt",
    { eventOverrides: { customerId } },
    /EVENT_CLAIM_CONFLICT/,
  ],
  [
    "Abgeschlossenes Ereignis abgelehnt",
    { eventOverrides: { status: "processed" } },
    /EVENT_CLAIM_CONFLICT/,
  ],
  [
    "Falsche Shop-Zuordnung abgelehnt",
    { customerOverrides: { shop: "foreign.example" } },
    /CUSTOMER_UNRESOLVED/,
  ],
  [
    "Ungueltige Kunden-ID abgelehnt",
    { customerOverrides: { customerId: "invalid" } },
    /CUSTOMER_UNRESOLVED/,
  ],
  [
    "Fremde Abonnement-Zuordnung abgelehnt",
    { customerOverrides: { stripeSubscriptionId: "sub_other" } },
    /CUSTOMER_UNRESOLVED/,
  ],
  [
    "Stripe-Fehler vor Sperrerwerb weitergegeben",
    { customerFailure: true },
    /STRIPE_API_FAILED/,
  ],
  [
    "Fehler beim Sperrerwerb weitergegeben",
    { acquireFailure: true },
    /LOCK_ACQUIRE_FAILED/,
  ],
];

for (const [name, options, pattern] of invalidCases) {
  await test(name, async () => {
    const mock = createMock(options);

    await assert.rejects(
      () => mock.run(),
      pattern
    );

    assertNoTagCall(mock);
    assert.equal(mock.state.lock, null);
  });
}

const releaseCases = [
  [
    "Unvollstaendige Vertragsdaten sicher freigegeben",
    { decisionOverrides: { complete: false } },
    "SYNC_INCOMPLETE",
  ],
  [
    "Fremde Kundenentscheidung sicher freigegeben",
    { decisionOverrides: { customerId: "other" } },
    "SYNC_INCOMPLETE",
  ],
  [
    "Fremde Shop-Entscheidung sicher freigegeben",
    { decisionOverrides: { shop: "foreign.example" } },
    "SYNC_INCOMPLETE",
  ],
  [
    "Ungueltige Tag-Entscheidung sicher freigegeben",
    { decisionOverrides: { tagDecision: "invalid" } },
    "SYNC_INCOMPLETE",
  ],
  [
    "Stripe-Fehler vor Tag-Aufruf sicher freigegeben",
    { decisionFailure: true },
    "STRIPE_API_FAILED",
  ],
  [
    "Admin-Verbindungsfehler sicher freigegeben",
    { adminFailure: true },
    "ADMIN_API_FAILED",
  ],
];

for (const [name, options, reason] of releaseCases) {
  await test(name, async () => {
    const mock = createMock(options);
    const result = await mock.run();

    assert.equal(result.success, false);
    assert.equal(result.reason, reason);
    assert.equal(result.released, true);
    assert.equal(result.lockRetained, false);
    assert.equal(result.retryAllowed, true);
    assert.equal(mock.state.lock, null);
    assert.equal(mock.state.event.status, "failed");
    assert.equal(mock.state.event.customerId, null);
    assert.equal(mock.state.event.processingToken, null);

    assertNoTagCall(mock);
  });
}

const blockedCases = [
  [
    "Erste fehlgeschlagene Sperrpruefung blockiert",
    { failVerificationAt: 1 },
    "CUSTOMER_SYNC_LOCK_CONFLICT",
  ],
  [
    "Sperrverlust nach Vertragsauswertung blockiert",
    { failVerificationAt: 2 },
    "CUSTOMER_SYNC_LOCK_CONFLICT",
  ],
  [
    "Sperrverlust vor Tag-Abfrage blockiert",
    { failVerificationAt: 3 },
    "CUSTOMER_SYNC_LOCK_CONFLICT",
  ],
  [
    "Fehler bei Sperrpruefung sicher behandelt",
    { throwVerificationAt: 1 },
    "LOCKED_PROCESSING_FAILED",
  ],
];

for (const [name, options, reason] of blockedCases) {
  await test(name, async () => {
    await expectBlocked(options, reason);
  });
}

await test(
  "Fehlerhafte Tag-Abfrage behaelt Sperre",
  async () => {
    await expectBlocked(
      { tagFailure: true },
      "LOCKED_PROCESSING_FAILED",
      false
    );
  }
);

await test(
  "Unerwartete Tag-Aenderung als Fehler erkannt",
  async () => {
    await expectBlocked(
      { tagResultOverrides: { changed: true } },
      "DRY_RUN_RESULT_INVALID",
      false
    );
  }
);

await test(
  "Fehlende Tag-Bestaetigung blockiert",
  async () => {
    await expectBlocked(
      { tagResultOverrides: { tagPresent: undefined } },
      "DRY_RUN_RESULT_INVALID",
      false
    );
  }
);

await test(
  "Abweichendes Tag-Ergebnis blockiert",
  async () => {
    await expectBlocked(
      { tagResultOverrides: { decision: "remove" } },
      "DRY_RUN_RESULT_INVALID",
      false
    );
  }
);

await test(
  "Sperrkonflikt nach Tag-Abfrage erkannt",
  async () => {
    await expectBlocked(
      { failVerificationAt: 4 },
      "CUSTOMER_SYNC_LOCK_CONFLICT",
      false
    );
  }
);

await test(
  "Verarbeitung erfolgt in korrekter Reihenfolge",
  async () => {
    const mock = createMock();

    await mock.run();

    assert.deepEqual(mock.calls, [
      "readEvent",
      "resolveCustomer",
      "acquireLock",
      "verifyLock",
      "resolveDecision",
      "verifyLock",
      "loadAdmin",
      "verifyLock",
      "applyTag",
      "verifyLock",
    ]);
  }
);

await test(
  "Erfolgreicher Dry-Run schliesst Ereignis nicht ab",
  async () => {
    const mock = createMock();
    const result = await mock.run();

    assert.equal(result.success, true);
    assert.equal(result.lockRetained, true);

    assertLockRetained(mock);

    assert.equal(mock.state.tagPresent, false);

    assert.equal(
      "processingToken" in result,
      false
    );
  }
);

await test(
  "Fehlerfreigabe mit ungewissem Ergebnis blockiert",
  async () => {
    const mock = createMock({
      decisionFailure: true,
      releaseFailure: true,
    });

    const result = await mock.run();

    assert.equal(result.success, false);
    assert.equal(result.reason, "FAILURE_RELEASE_UNCONFIRMED");
    assert.equal(result.retryAllowed, false);
    assert.equal(result.lockRetained, null);

    assertNoTagCall(mock);
  }
);

await test(
  "Verlorene Sperre verhindert Fehlerfreigabe",
  async () => {
    const mock = createMock({
      decisionFailure: true,
      failVerificationAt: 2,
    });

    const result = await mock.run();

    assert.equal(result.success, false);
    assert.equal(result.reason, "CUSTOMER_SYNC_LOCK_CONFLICT");

    assert.equal(
      mock.calls.includes("failBeforeWrite"),
      false
    );

    assertNoTagCall(mock);
  }
);

await test(
  "Fehler nach Tag-Aufruf verhindert Fehlerfreigabe",
  async () => {
    const mock = createMock({
      tagFailure: true,
    });

    const result = await mock.run();

    assert.equal(result.success, false);

    assert.equal(
      mock.calls.includes("failBeforeWrite"),
      false
    );

    assertLockRetained(mock);
  }
);

await test(
  "Erfolgreicher Dry-Run nutzt keine Fehlerfreigabe",
  async () => {
    const mock = createMock();
    const result = await mock.run();

    assert.equal(result.success, true);

    assert.equal(
      mock.calls.includes("failBeforeWrite"),
      false
    );

    assertLockRetained(mock);
  }
);

console.log("");

console.log(
  `Alle ${passed} Stripe-Verarbeitungspruefungen bestanden.`
);
