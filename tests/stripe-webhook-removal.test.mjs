import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  processLockedStripeWebhookEvent,
} from "../app/services/stripe-webhook-processing.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const customerId = "gid://shopify/Customer/100001";
const stripeSubscriptionId = "sub_100001";

const flags = [
  "STRIPE_WEBHOOK_ENABLED",
  "STRIPE_CUSTOMER_TAG_WRITES_ENABLED",
  "STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED",
];

const previous = new Map(
  flags.map(name => [name, process.env[name]])
);

let passed = 0;

function restoreFlags() {
  for (const [name, value] of previous) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

async function test(name, operation) {
  try {
    for (const flag of flags) {
      process.env[flag] = "true";
    }

    await operation();

    passed++;
    console.log(`OK ${passed}: ${name}`);
  } finally {
    restoreFlags();
  }
}

function createMock(options = {}) {
  const calls = [];

  const state = {
    locked: false,
    tagPresent: options.tagPresent ?? true,
    status: "processing",
  };

  let verificationCount = 0;

  const record = {
    eventId: "evt_100001",
    status: "processing",
    processingToken: randomUUID(),
    stripeSubscriptionId,
    customerId: null,
  };

  const identity = {
    shop,
    customerId,
    eventId: record.eventId,
    stripeSubscriptionId,
    processingToken: record.processingToken,
  };

  const db = Object.freeze({ simulated: true });

  const admin = {
    async graphql() {
      throw new Error("REAL_API_CALL_FORBIDDEN");
    },
  };

  const input = {
    db,
    record,

    async loadAdmin(requestedShop) {
      calls.push("loadAdmin");

      assert.equal(requestedShop, shop);

      return admin;
    },
  };

  const dependencies = {
    async prepare(args) {
      calls.push("prepare");

      assert.equal(args.db, db);
      assert.equal(args.record.eventId, record.eventId);

      state.locked = true;

      return {
        success: true,
        dryRun: true,
        changed: false,
        lockAcquired: true,
        lockRetained: true,
        customerId,
        decision: "remove",
        tagPresent: state.tagPresent,
        wouldChange: state.tagPresent,
        ...options.prepareOverrides,
      };
    },

    async verifyLock(database, suppliedIdentity) {
      calls.push("verifyLock");

      assert.equal(database, db);
      assert.deepEqual(suppliedIdentity, identity);

      verificationCount++;

      if (
        options.revokeFlagAtVerification ===
        verificationCount
      ) {
        delete process.env[options.revokeFlag];
      }

      if (
        options.failVerificationAt ===
        verificationCount
      ) {
        return false;
      }

      if (
        options.throwVerificationAt ===
        verificationCount
      ) {
        throw new Error("SIMULATED_LOCK_FAILURE");
      }

      return state.locked;
    },

    async resolveCustomer(id) {
      calls.push("resolveCustomer");

      assert.equal(id, stripeSubscriptionId);

      return {
        type: "marktblatt",
        shop,
        customerId,
        stripeSubscriptionId,
        stripeCustomerId: "cus_100001",
        ...options.customerOverrides,
      };
    },

    async resolveDecision(customer) {
      calls.push("resolveDecision");

      assert.equal(customer.customerId, customerId);

      if (options.decisionFailure) {
        throw new Error("SIMULATED_STRIPE_FAILURE");
      }

      return {
        shop,
        customerId,
        complete: true,
        tagDecision: "remove",
        subscriptionCount: 2,
        validSubscriptionCount: 0,
        ...options.decisionOverrides,
      };
    },

    async applyTag(args) {
      calls.push("applyTag");

      assert.equal(args.admin, admin);
      assert.equal(args.shop, shop);
      assert.equal(args.customerId, customerId);
      assert.equal(args.complete, true);
      assert.equal(args.dryRun, false);
      assert.equal(state.locked, true);

      const expectedDecision =
        options.decisionOverrides?.tagDecision ??
        "remove";

      assert.equal(args.decision, expectedDecision);

      const expectedTagPresent =
        expectedDecision === "add";

      const changed =
        state.tagPresent !== expectedTagPresent;

      state.tagPresent = expectedTagPresent;

      if (options.writeFailure) {
        throw new Error("SIMULATED_WRITE_FAILURE");
      }

      return {
        success: true,
        changed,
        decision: expectedDecision,
        tagPresent: expectedTagPresent,
        ...options.writeResultOverrides,
      };
    },

    async completeEvent(database, suppliedIdentity) {
      calls.push("completeEvent");

      assert.equal(database, db);
      assert.deepEqual(suppliedIdentity, identity);
      assert.equal(state.locked, true);

      const expectedTagPresent =
        options.decisionOverrides?.tagDecision === "add";

      assert.equal(
        state.tagPresent,
        expectedTagPresent
      );

      if (options.completionFailure) {
        throw new Error("SIMULATED_COMPLETION_FAILURE");
      }

      if (options.completionResultOverrides) {
        return {
          success: true,
          completed: true,
          released: true,
          eventId: identity.eventId,
          customerId,
          ...options.completionResultOverrides,
        };
      }

      state.status = "processed";
      state.locked = false;

      return {
        success: true,
        completed: true,
        released: true,
        eventId: identity.eventId,
        customerId,
      };
    },

    async failBeforeWrite(database, args) {
      calls.push("failBeforeWrite");

      assert.equal(database, db);
      assert.equal(state.locked, true);
      assert.equal(calls.includes("applyTag"), false);
      assert.equal(calls.includes("completeEvent"), false);

      const { errorCode, ...suppliedIdentity } = args;

      assert.deepEqual(suppliedIdentity, identity);
      assert.equal(errorCode, "SYNC_INCOMPLETE");

      if (options.releaseFailure) {
        throw new Error("SIMULATED_RELEASE_FAILURE");
      }

      state.status = "failed";
      state.locked = false;

      return {
        success: true,
        failed: true,
        released: true,
        eventId: identity.eventId,
        customerId,
      };
    },
  };

  return {
    calls,
    state,

    run() {
      return processLockedStripeWebhookEvent(
        input,
        dependencies
      );
    },
  };
}

function assertNoWrite(mock) {
  assert.equal(mock.calls.includes("applyTag"), false);
  assert.equal(mock.calls.includes("completeEvent"), false);
}

function assertNoRelease(mock) {
  assert.equal(
    mock.calls.includes("failBeforeWrite"),
    false
  );
}

try {
  await test(
    "Freigegebene Entfernung erfolgreich abgeschlossen",
    async () => {
      const mock = createMock();
      const result = await mock.run();

      assert.equal(result.success, true);
      assert.equal(result.decision, "remove");
      assert.equal(result.changed, true);
      assert.equal(result.tagPresent, false);
      assert.equal(result.completed, true);
      assert.equal(result.released, true);
      assert.equal(mock.state.tagPresent, false);
      assert.equal(mock.state.status, "processed");
      assert.equal(mock.state.locked, false);

      assertNoRelease(mock);
    }
  );

  await test(
    "Bereits fehlender Tag erfordert keine Aenderung",
    async () => {
      const mock = createMock({
        tagPresent: false,
      });

      const result = await mock.run();

      assert.equal(result.success, true);
      assert.equal(result.changed, false);
      assert.equal(result.tagPresent, false);
      assert.equal(result.completed, true);
    }
  );

  await test(
    "Entfernung erfolgt in korrekter Reihenfolge",
    async () => {
      const mock = createMock();

      const result = await mock.run();

      assert.equal(result.success, true);

      assert.deepEqual(mock.calls, [
        "prepare",
        "verifyLock",
        "resolveCustomer",
        "loadAdmin",
        "resolveDecision",
        "verifyLock",
        "applyTag",
        "verifyLock",
        "completeEvent",
      ]);
    }
  );

  for (const flag of flags) {
    for (const value of [
      undefined,
      "false",
      "TRUE",
    ]) {
      await test(
        "Fehlende oder ungueltige Freigabe: " +
          flag + " / " + String(value),
        async () => {
          if (value === undefined) {
            delete process.env[flag];
          } else {
            process.env[flag] = value;
          }

          const mock = createMock();
          const result = await mock.run();

          assert.equal(result.success, false);
          assert.equal(mock.state.tagPresent, true);

          assertNoWrite(mock);
        }
      );
    }
  }

  const invalidCases = [
    [
      "Erste Entscheidung erlaubt keine Entfernung",
      {
        prepareOverrides: {
          decision: "add",
        },
      },
    ],
    [
      "Erste Entscheidung unklar",
      {
        prepareOverrides: {
          decision: "unchanged",
        },
      },
    ],
    [
      "Zweite Entscheidung unklar",
      {
        decisionOverrides: {
          tagDecision: "unchanged",
        },
      },
    ],
    [
      "Unvollstaendige Vertragsdaten",
      {
        decisionOverrides: {
          complete: false,
        },
      },
    ],
    [
      "Gueltiger Vertrag vorhanden",
      {
        decisionOverrides: {
          validSubscriptionCount: 1,
        },
      },
    ],
    [
      "Anzahl gueltiger Vertraege fehlt",
      {
        decisionOverrides: {
          validSubscriptionCount: undefined,
        },
      },
    ],
    [
      "Keine Vertraege vorhanden",
      {
        decisionOverrides: {
          subscriptionCount: 0,
        },
      },
    ],
    [
      "Vertragsanzahl fehlt",
      {
        decisionOverrides: {
          subscriptionCount: undefined,
        },
      },
    ],
    [
      "Ungueltige Vertragsanzahl",
      {
        decisionOverrides: {
          subscriptionCount: 1.5,
        },
      },
    ],
    [
      "Fremder Kunde",
      {
        decisionOverrides: {
          customerId: "other",
        },
      },
    ],
    [
      "Fremder Shop",
      {
        decisionOverrides: {
          shop: "foreign.example",
        },
      },
    ],
    [
      "Geaenderte Kundenzuordnung",
      {
        customerOverrides: {
          customerId: "other",
        },
      },
    ],
    [
      "Stripe-Abfrage fehlgeschlagen",
      {
        decisionFailure: true,
      },
    ],
  ];

  for (const [name, options] of invalidCases) {
    await test(
      name + " blockiert Entfernung",
      async () => {
        const mock = createMock(options);
        const result = await mock.run();

        assert.equal(result.success, false);
        assert.equal(result.released, true);
        assert.equal(mock.state.tagPresent, true);
        assert.equal(mock.state.locked, false);

        assertNoWrite(mock);
      }
    );
  }

  for (const flag of flags) {
    await test(
      "Entzogene Freigabe unmittelbar vor Schreiben: " +
        flag,
      async () => {
        const mock = createMock({
          revokeFlagAtVerification: 2,
          revokeFlag: flag,
        });

        const result = await mock.run();

        assert.equal(result.success, false);
        assert.equal(result.released, true);
        assert.equal(mock.state.tagPresent, true);

        assertNoWrite(mock);
      }
    );
  }

  for (const stage of [1, 2]) {
    await test(
      "Sperrverlust vor Entfernung: " + stage,
      async () => {
        const mock = createMock({
          failVerificationAt: stage,
        });

        const result = await mock.run();

        assert.equal(result.success, false);
        assert.equal(result.retryAllowed, false);
        assert.equal(mock.state.tagPresent, true);

        assertNoWrite(mock);
        assertNoRelease(mock);
      }
    );
  }

  const uncertainCases = [
    [
      "Ungewisser Entfernungsausgang",
      { writeFailure: true },
    ],
    [
      "Tag weiterhin vorhanden",
      {
        writeResultOverrides: {
          tagPresent: true,
        },
      },
    ],
    [
      "Abweichende Schreibentscheidung",
      {
        writeResultOverrides: {
          decision: "add",
        },
      },
    ],
    [
      "Fehlende Aenderungsbestaetigung",
      {
        writeResultOverrides: {
          changed: undefined,
        },
      },
    ],
    [
      "Sperrverlust nach Entfernung",
      { failVerificationAt: 3 },
    ],
    [
      "Fehler bei Sperrpruefung nach Entfernung",
      { throwVerificationAt: 3 },
    ],
    [
      "Ungewisser Ereignisabschluss",
      { completionFailure: true },
    ],
    [
      "Nicht bestaetigte Sperrfreigabe",
      {
        completionResultOverrides: {
          released: false,
        },
      },
    ],
    [
      "Fremde Abschlussidentitaet",
      {
        completionResultOverrides: {
          eventId: "evt_other",
        },
      },
    ],
  ];

  for (const [name, options] of uncertainCases) {
    await test(
      name + " verhindert automatische Wiederholung",
      async () => {
        const mock = createMock(options);
        const result = await mock.run();

        assert.equal(result.success, false);
        assert.equal(result.retryAllowed, false);
        assert.equal(result.writeAttempted, true);
        assert.equal(mock.state.locked, true);

        assertNoRelease(mock);
      }
    );
  }

  await test(
    "Ungewisse Fehlerfreigabe verhindert Wiederholung",
    async () => {
      const mock = createMock({
        decisionFailure: true,
        releaseFailure: true,
      });

      const result = await mock.run();

      assert.equal(result.success, false);
      assert.equal(result.retryAllowed, false);
      assert.equal(mock.state.tagPresent, true);

      assertNoWrite(mock);
    }
  );

  await test(
    "Neuer gueltiger Vertrag fuehrt zur Tag-Vergabe",
    async () => {
      const mock = createMock({
        tagPresent: false,
        decisionOverrides: {
          tagDecision: "add",
          validSubscriptionCount: 1,
        },
      });

      const result = await mock.run();

      assert.equal(result.success, true);
      assert.equal(result.decision, "add");
      assert.equal(result.tagPresent, true);
      assert.equal(mock.state.tagPresent, true);
    }
  );

  await test(
    "Deaktivierte Entfernung blockiert Tag-Vergabe nicht",
    async () => {
      delete process.env.STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED;

      const mock = createMock({
        tagPresent: false,
        prepareOverrides: {
          decision: "add",
        },
        decisionOverrides: {
          tagDecision: "add",
          validSubscriptionCount: 1,
        },
      });

      const result = await mock.run();

      assert.equal(result.success, true);
      assert.equal(result.decision, "add");
      assert.equal(result.tagPresent, true);
    }
  );

  await test(
    "Erfolgreiche Entfernung gibt keinen Token aus",
    async () => {
      const mock = createMock();
      const result = await mock.run();

      assert.equal(result.success, true);
      assert.equal("processingToken" in result, false);
    }
  );

  console.log("");
  console.log(
    `Alle ${passed} Tag-Entfernungspruefungen bestanden.`
  );

} finally {
  restoreFlags();
}
