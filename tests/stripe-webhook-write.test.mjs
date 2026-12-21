import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  processLockedStripeWebhookEvent,
} from "../app/services/stripe-webhook-processing.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const customerId = "gid://shopify/Customer/100001";
const stripeSubscriptionId = "sub_100001";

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

const envName = "STRIPE_CUSTOMER_TAG_WRITES_ENABLED";
const previousEnv = process.env[envName];

let passed = 0;

async function test(name, operation) {
  process.env[envName] = "true";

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
    locked: false,
    status: "processing",
    tagPresent: options.tagPresent ?? false,
  };

  const db = Object.freeze({ simulated: true });

  const admin = {
    async graphql() {
      throw new Error("REAL_API_CALL_FORBIDDEN");
    },
  };

  const input = {
    db,
    record: { ...record },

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
    async prepare(args) {
      calls.push("prepare");

      assert.equal(args.db, db);
      assert.equal(args.record.eventId, record.eventId);

      if (options.prepareFailure) {
        throw new Error("PREPARATION_FAILED");
      }

      if (options.prepareResult) {
        return options.prepareResult;
      }

      state.locked = true;

      return {
        success: true,
        dryRun: true,
        changed: false,
        lockAcquired: true,
        lockRetained: true,
        customerId,
        decision: "add",
        ...options.prepareOverrides,
      };
    },

    async verifyLock(database, suppliedIdentity) {
      calls.push("verifyLock");
      verifyCount++;

      assert.equal(database, db);
      assert.deepEqual(suppliedIdentity, identity);

      if (options.failVerificationAt === verifyCount) {
        return false;
      }

      if (options.throwVerificationAt === verifyCount) {
        throw new Error("LOCK_VERIFICATION_FAILED");
      }

      return state.locked;
    },

    async resolveCustomer(id) {
      calls.push("resolveCustomer");

      assert.equal(id, stripeSubscriptionId);

      if (options.customerFailure) {
        throw new Error("STRIPE_API_FAILED");
      }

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
        throw new Error("STRIPE_API_FAILED");
      }

      if (options.disableWritesDuringProcessing) {
        delete process.env[envName];
      }

      return {
        shop,
        customerId,
        complete: true,
        tagDecision: "add",
        ...options.decisionOverrides,
      };
    },

    async applyTag(args) {
      calls.push("applyTag");

      assert.equal(args.admin, admin);
      assert.equal(args.shop, shop);
      assert.equal(args.customerId, customerId);
      assert.equal(args.decision, "add");
      assert.equal(args.complete, true);
      assert.equal(args.dryRun, false);
      assert.equal(state.locked, true);

      const changed = !state.tagPresent;

      state.tagPresent = true;

      if (options.writeFailure) {
        throw new Error("WRITE_UNCONFIRMED");
      }

      return {
        success: true,
        changed,
        decision: "add",
        tagPresent: true,
        ...options.writeResultOverrides,
      };
    },

    async completeEvent(database, suppliedIdentity) {
      calls.push("completeEvent");

      assert.equal(database, db);
      assert.deepEqual(suppliedIdentity, identity);
      assert.equal(state.locked, true);
      assert.equal(state.tagPresent, true);

      if (options.completionFailure) {
        throw new Error("COMPLETION_UNCONFIRMED");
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
        throw new Error("RELEASE_UNCONFIRMED");
      }

      if (options.releaseResultOverrides) {
        return {
          success: true,
          failed: true,
          released: true,
          eventId: identity.eventId,
          customerId,
          ...options.releaseResultOverrides,
        };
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
    "Fehlende Schreibfreigabe blockiert Verarbeitung",
    async () => {
      delete process.env[envName];

      const mock = createMock();
      const result = await mock.run();

      assert.equal(result.success, false);
      assert.equal(
        result.reason,
        "CUSTOMER_TAG_WRITES_DISABLED"
      );

      assert.deepEqual(mock.calls, []);
    }
  );

  await test(
    "Ungueltige Schreibfreigabe blockiert Verarbeitung",
    async () => {
      process.env[envName] = "TRUE";

      const mock = createMock();
      const result = await mock.run();

      assert.equal(
        result.reason,
        "CUSTOMER_TAG_WRITES_DISABLED"
      );

      assert.deepEqual(mock.calls, []);
    }
  );

  await test(
    "Gueltiges Abonnement fuehrt zur Tag-Vergabe",
    async () => {
      const mock = createMock();
      const result = await mock.run();

      assert.equal(result.success, true);
      assert.equal(result.changed, true);
      assert.equal(result.tagPresent, true);
      assert.equal(result.completed, true);
      assert.equal(result.released, true);
      assert.equal(mock.state.status, "processed");
      assert.equal(mock.state.locked, false);

      assertNoRelease(mock);
    }
  );

  await test(
    "Vorhandener Tag wird nicht erneut veraendert",
    async () => {
      const mock = createMock({ tagPresent: true });
      const result = await mock.run();

      assert.equal(result.success, true);
      assert.equal(result.changed, false);
      assert.equal(result.completed, true);
      assert.equal(mock.state.locked, false);
    }
  );

  await test(
    "Schreiboperationen erfolgen in korrekter Reihenfolge",
    async () => {
      const mock = createMock();

      await mock.run();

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

  for (const [name, prepareResult] of [
    [
      "Fremder Shop wird nicht verarbeitet",
      { success: true, ignored: true },
    ],
    [
      "Belegte Kundensperre verhindert Schreiboperation",
      {
        success: false,
        reason: "CUSTOMER_SYNC_LOCK_BUSY",
      },
    ],
    [
      "Fehlgeschlagene Vorbereitung verhindert Schreiboperation",
      {
        success: false,
        reason: "SYNC_INCOMPLETE",
      },
    ],
  ]) {
    await test(name, async () => {
      const mock = createMock({ prepareResult });
      const result = await mock.run();

      assert.deepEqual(result, prepareResult);
      assert.deepEqual(mock.calls, ["prepare"]);
    });
  }

  await test(
    "Vorbereitungsfehler wird weitergegeben",
    async () => {
      const mock = createMock({
        prepareFailure: true,
      });

      await assert.rejects(
        () => mock.run(),
        /PREPARATION_FAILED/
      );

      assertNoWrite(mock);
      assertNoRelease(mock);
    }
  );

  for (const [name, prepareOverrides] of [
    [
      "Vorbereitung ohne Dry-Run abgelehnt",
      { dryRun: false },
    ],
    [
      "Vorbereitung mit unerwarteter Aenderung abgelehnt",
      { changed: true },
    ],
    [
      "Vorbereitung ohne Sperre abgelehnt",
      { lockAcquired: false },
    ],
    [
      "Vorbereitung ohne gehaltene Sperre abgelehnt",
      { lockRetained: false },
    ],
    [
      "Vorbereitung mit ungueltiger Kunden-ID abgelehnt",
      { customerId: "invalid" },
    ],
  ]) {
    await test(name, async () => {
      const mock = createMock({ prepareOverrides });

      await assert.rejects(
        () => mock.run(),
        /INVALID_PREPARATION_RESULT/
      );

      assertNoWrite(mock);
      assertNoRelease(mock);
    });
  }

  const releaseCases = [
    [
      "Tag-Entfernung bleibt deaktiviert",
      { decisionOverrides: { tagDecision: "remove" } },
      "CUSTOMER_TAG_REMOVAL_DISABLED",
    ],
    [
      "Unklarer Vertragsstatus verhindert Tag-Aenderung",
      { decisionOverrides: { tagDecision: "unchanged" } },
      "SUBSCRIPTION_STATUS_UNCERTAIN",
    ],
    [
      "Unvollstaendige Vertragsdaten sicher freigegeben",
      { decisionOverrides: { complete: false } },
      "SYNC_INCOMPLETE",
    ],
    [
      "Fremde Kundenentscheidung blockiert",
      { decisionOverrides: { customerId: "other" } },
      "SYNC_INCOMPLETE",
    ],
    [
      "Fremde Shop-Entscheidung blockiert",
      { decisionOverrides: { shop: "foreign.example" } },
      "SYNC_INCOMPLETE",
    ],
    [
      "Ungueltige Tag-Entscheidung blockiert",
      { decisionOverrides: { tagDecision: "invalid" } },
      "SYNC_INCOMPLETE",
    ],
    [
      "Geaenderte Kundenzuordnung blockiert",
      { customerOverrides: { customerId: "other" } },
      "CUSTOMER_UNRESOLVED",
    ],
    [
      "Geaenderte Shop-Zuordnung blockiert",
      { customerOverrides: { shop: "foreign.example" } },
      "CUSTOMER_UNRESOLVED",
    ],
    [
      "Geaenderte Abonnement-Zuordnung blockiert",
      { customerOverrides: { stripeSubscriptionId: "sub_other" } },
      "CUSTOMER_UNRESOLVED",
    ],
    [
      "Stripe-Kundenabfrage vor Schreiboperation fehlgeschlagen",
      { customerFailure: true },
      "PRE_WRITE_PROCESSING_FAILED",
    ],
    [
      "Stripe-Vertragsabfrage vor Schreiboperation fehlgeschlagen",
      { decisionFailure: true },
      "PRE_WRITE_PROCESSING_FAILED",
    ],
    [
      "Admin-Verbindung vor Schreiboperation fehlgeschlagen",
      { adminFailure: true },
      "PRE_WRITE_PROCESSING_FAILED",
    ],
    [
      "Entzogene Schreibfreigabe verhindert Schreiboperation",
      { disableWritesDuringProcessing: true },
      "CUSTOMER_TAG_WRITES_DISABLED",
    ],
  ];

  for (const [name, options, reason] of releaseCases) {
    await test(name, async () => {
      const mock = createMock(options);
      const result = await mock.run();

      assert.equal(result.success, false);
      assert.equal(result.reason, reason);
      assert.equal(result.released, true);
      assert.equal(result.retryAllowed, true);
      assert.equal(mock.state.status, "failed");
      assert.equal(mock.state.locked, false);

      assertNoWrite(mock);
    });
  }

  for (const stage of [1, 2]) {
    await test(
      `Fehlgeschlagene Sperrpruefung ${stage} blockiert Schreiben`,
      async () => {
        const mock = createMock({
          failVerificationAt: stage,
        });

        const result = await mock.run();

        assert.equal(result.success, false);
        assert.equal(
          result.reason,
          "CUSTOMER_SYNC_LOCK_CONFLICT"
        );

        assert.equal(result.retryAllowed, false);

        assertNoWrite(mock);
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

      assert.equal(
        result.reason,
        "FAILURE_RELEASE_UNCONFIRMED"
      );

      assert.equal(result.retryAllowed, false);
      assert.equal(result.lockRetained, null);

      assertNoWrite(mock);
    }
  );

  await test(
    "Widerspruechliche Fehlerfreigabe wird abgelehnt",
    async () => {
      const mock = createMock({
        decisionFailure: true,
        releaseResultOverrides: {
          released: false,
        },
      });

      const result = await mock.run();

      assert.equal(
        result.reason,
        "FAILURE_RELEASE_UNCONFIRMED"
      );

      assert.equal(result.retryAllowed, false);

      assertNoWrite(mock);
    }
  );

  await test(
    "Sperrverlust verhindert Fehlerfreigabe",
    async () => {
      const mock = createMock({
        decisionFailure: true,
        failVerificationAt: 2,
      });

      const result = await mock.run();

      assert.equal(
        result.reason,
        "CUSTOMER_SYNC_LOCK_CONFLICT"
      );

      assertNoWrite(mock);
      assertNoRelease(mock);
    }
  );

  const uncertainCases = [
    [
      "Ungewisser Schreibausgang verhindert Freigabe",
      { writeFailure: true },
      "WRITE_OR_COMPLETION_UNCONFIRMED",
      false,
    ],
    [
      "Nicht bestaetigter Tag verhindert Abschluss",
      { writeResultOverrides: { tagPresent: false } },
      "TAG_WRITE_UNCONFIRMED",
      false,
    ],
    [
      "Abweichende Tag-Entscheidung verhindert Abschluss",
      { writeResultOverrides: { decision: "remove" } },
      "TAG_WRITE_UNCONFIRMED",
      false,
    ],
    [
      "Fehlende Aenderungsbestaetigung verhindert Abschluss",
      { writeResultOverrides: { changed: undefined } },
      "TAG_WRITE_UNCONFIRMED",
      false,
    ],
    [
      "Sperrverlust nach Schreiboperation verhindert Abschluss",
      { failVerificationAt: 3 },
      "CUSTOMER_SYNC_LOCK_CONFLICT",
      false,
    ],
    [
      "Ungewisser Ereignisabschluss verhindert Wiederholung",
      { completionFailure: true },
      "WRITE_OR_COMPLETION_UNCONFIRMED",
      true,
    ],
    [
      "Nicht bestaetigte Sperrfreigabe verhindert Erfolgsmeldung",
      { completionResultOverrides: { released: false } },
      "EVENT_COMPLETION_UNCONFIRMED",
      true,
    ],
    [
      "Abweichende Abschlussidentitaet verhindert Erfolgsmeldung",
      { completionResultOverrides: { eventId: "evt_other" } },
      "EVENT_COMPLETION_UNCONFIRMED",
      true,
    ],
  ];

  for (
    const [name, options, reason, completionAttempted]
    of uncertainCases
  ) {
    await test(name, async () => {
      const mock = createMock(options);
      const result = await mock.run();

      assert.equal(result.success, false);
      assert.equal(result.reason, reason);
      assert.equal(result.writeAttempted, true);
      assert.equal(
        result.completionAttempted,
        completionAttempted
      );

      assert.equal(result.retryAllowed, false);
      assert.equal(result.lockRetained, null);

      assertNoRelease(mock);

      assert.equal(
        mock.calls.includes("completeEvent"),
        completionAttempted
      );
    });
  }

  await test(
    "Erfolgreiches Ergebnis enthaelt keinen Verarbeitungstoken",
    async () => {
      const mock = createMock();
      const result = await mock.run();

      assert.equal(result.success, true);
      assert.equal("processingToken" in result, false);
    }
  );

  // SAFE_LOCK_VERIFICATION_TESTS

  for (const stage of [1, 2, 3]) {
    await test(
      `Ausnahme bei Sperrpruefung ${stage} verhindert Freigabe`,
      async () => {
        const mock = createMock({
          throwVerificationAt: stage,
        });

        const result = await mock.run();

        assert.equal(result.success, false);
        assert.equal(
          result.reason,
          "CUSTOMER_SYNC_LOCK_CONFLICT"
        );

        assert.equal(result.retryAllowed, false);
        assert.equal(result.lockRetained, null);
        assert.equal(mock.state.locked, true);
        assert.equal(mock.state.status, "processing");

        assertNoRelease(mock);

        assert.equal(
          mock.calls.includes("completeEvent"),
          false
        );

        assert.equal(
          mock.calls.includes("applyTag"),
          stage === 3
        );
      }
    );
  }

  await test(
    "Ausnahme bei Sperrpruefung verhindert Fehlerfreigabe",
    async () => {
      const mock = createMock({
        decisionFailure: true,
        throwVerificationAt: 2,
      });

      const result = await mock.run();

      assert.equal(result.success, false);
      assert.equal(
        result.reason,
        "CUSTOMER_SYNC_LOCK_CONFLICT"
      );

      assert.equal(result.retryAllowed, false);
      assert.equal(mock.state.locked, true);
      assert.equal(mock.state.status, "processing");

      assertNoWrite(mock);
      assertNoRelease(mock);
    }
  );

  console.log("");
  console.log(
    `Alle ${passed} Stripe-Schreiblogikpruefungen bestanden.`
  );

} finally {
  if (previousEnv === undefined) {
    delete process.env[envName];
  } else {
    process.env[envName] = previousEnv;
  }
}
