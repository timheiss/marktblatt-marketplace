import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  createStripeWebhookAction,
  loader,
} from "../app/services/stripe-webhook-handler.server.js";

const version = "2026-07-29.dahlia";
const eventId = "evt_100001";
const subscriptionId = "sub_100001";
const token = randomUUID();

let passed = 0;

function createMock(options = {}) {
  const calls = [];

  const event = {
    id: eventId,
    type: "customer.subscription.updated",
    livemode: true,
    api_version: version,
    created: 1797500000,
    data: {
      object: {
        object: "subscription",
        id: subscriptionId,
      },
    },
    ...options.event,
  };

  const record = {
    eventId,
    stripeSubscriptionId: subscriptionId,
    status: "received",
    processingToken: null,
    processedAt: null,
    customerId: null,
    ...options.record,
  };

  const env = {
    STRIPE_WEBHOOK_ENABLED: "true",
    STRIPE_CUSTOMER_TAG_WRITES_ENABLED: "true",
    ...options.env,
  };

  const db = {
    stripeWebhookEvent: {
      async findUnique() {
        calls.push("confirm");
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

  const action = createStripeWebhookAction({
    db,
    env,
    STRIPE_API_VERSION: version,

    STRIPE_EVENT_TYPES: [
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "invoice.paid",
      "invoice.payment_failed",
    ],

    verifyStripeWebhook(rawBody, signature) {
      calls.push("verify");

      assert.ok(Buffer.isBuffer(rawBody));

      if (
        signature !== "simulated-signature" ||
        options.invalidSignature ||
        event.livemode !== true
      ) {
        throw new Error("INVALID_SIGNATURE");
      }

      return event;
    },

    async registerStripeWebhookEvent(database, incoming, sub) {
      calls.push("register");

      assert.equal(database, db);
      assert.equal(incoming.id, eventId);
      assert.equal(sub, subscriptionId);

      if (options.storageFailure) {
        throw new Error("STORAGE_FAILED");
      }

      return { ...record };
    },

    async claimStripeWebhookEvent() {
      calls.push("claim");

      if (options.claimBlocked) {
        return null;
      }

      record.status = "processing";
      record.processingToken = token;

      return token;
    },

    async completeStripeWebhookEvent() {
      calls.push("complete");
      finish();
      return true;
    },

    async failStripeWebhookEvent() {
      calls.push("fail");

      if (options.boundFailure) {
        throw new Error("EVENT_FAILURE_CONFLICT");
      }

      record.status = "failed";
      record.processingToken = null;

      return true;
    },

    async processLockedStripeWebhookEvent(args) {
      calls.push("process");

      assert.equal(args.db, db);
      assert.equal(args.record.status, "processing");
      assert.equal(args.record.processingToken, token);

      if (options.processingFailure) {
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

    async loadMarktblattAdmin() {
      throw new Error("REAL_ADMIN_ACCESS_FORBIDDEN");
    },
  });

  return {
    calls,
    record,

    async run(requestOptions = {}) {
      const method = requestOptions.method ?? "POST";

      const headers = requestOptions.noSignature
        ? {}
        : { "stripe-signature": "simulated-signature" };

      const request = new Request(
        "https://example.invalid/webhooks/stripe",
        {
          method,
          headers,
          ...(method === "GET" ? {} : {
            body: requestOptions.body ?? "{}",
          }),
        }
      );

      const response = await action({ request });

      return {
        status: response.status,
        body: response.status === 405
          ? null
          : await response.json(),
      };
    },
  };
}

async function test(
  name,
  options,
  expectedStatus,
  expectedCalls,
  requestOptions = {},
  expectedError
) {
  const mock = createMock(options);
  const result = await mock.run(requestOptions);

  assert.equal(result.status, expectedStatus);
  assert.deepEqual(mock.calls, expectedCalls);

  if (expectedError) {
    assert.equal(result.body.error, expectedError);
  }

  passed++;
  console.log(`OK ${passed}: ${name}`);
}

const processed = {
  status: "processed",
  processingToken: null,
  processedAt: new Date(),
};

const invoice = {
  type: "invoice.paid",
  data: {
    object: {
      object: "invoice",
      parent: {
        subscription_details: {
          subscription: subscriptionId,
        },
      },
    },
  },
};

await test(
  "Webhook deaktiviert",
  { env: { STRIPE_WEBHOOK_ENABLED: "false" } },
  503, []
);

await test(
  "GET-Anfrage abgelehnt",
  {}, 405, [], { method: "GET" }
);

assert.equal((await loader()).status, 405);
passed++;
console.log(`OK ${passed}: Loader lehnt GET ab`);

await test(
  "Fehlende Signatur abgelehnt",
  {}, 400, [], { noSignature: true }
);

await test(
  "Ungueltige Signatur abgelehnt",
  { invalidSignature: true },
  400, ["verify"]
);

await test(
  "Testmodus abgelehnt",
  { event: { livemode: false } },
  400, ["verify"]
);

await test(
  "Leerer Request abgelehnt",
  {}, 400, [], { body: "" }
);

await test(
  "Zu grosser Request abgelehnt",
  {}, 413, [],
  { body: "x".repeat(1024 * 1024 + 1) }
);

await test(
  "Abweichende API-Version abgelehnt",
  { event: { api_version: "invalid" } },
  400, ["verify"]
);

await test(
  "Fremder Account abgelehnt",
  { event: { account: "acct_other" } },
  400, ["verify"]
);

await test(
  "Fremder Kontext abgelehnt",
  { event: { context: "other" } },
  400, ["verify"]
);

await test(
  "Nicht relevantes Ereignis ignoriert",
  { event: { type: "charge.succeeded" } },
  200, ["verify"]
);

await test(
  "Fehlende Abonnement-ID abgelehnt",
  {
    event: {
      data: { object: { object: "subscription" } },
    },
  },
  400, ["verify"]
);

await test(
  "Rechnung ohne Abonnement ignoriert",
  {
    event: {
      type: "invoice.paid",
      data: { object: { object: "invoice" } },
    },
  },
  200, ["verify"]
);

await test(
  "Schreibsperre verhindert Reservierung",
  {
    env: {
      STRIPE_CUSTOMER_TAG_WRITES_ENABLED: "false",
    },
  },
  503, ["verify", "register"]
);

await test(
  "Speicherfehler verhindert Verarbeitung",
  { storageFailure: true },
  503, ["verify", "register"]
);

await test(
  "Bereits verarbeitetes Ereignis bestaetigt",
  { record: processed },
  200, ["verify", "register", "checkLock"]
);

await test(
  "Abgeschlossenes Ereignis mit Restsperre blockiert",
  { record: processed, remainingLock: true },
  503, ["verify", "register", "checkLock"],
  {}, "EVENT_COMPLETION_UNCONFIRMED"
);

await test(
  "Abgeschlossenes Ereignis mit Token blockiert",
  { record: { ...processed, processingToken: token } },
  503, ["verify", "register", "checkLock"]
);

await test(
  "Abgeschlossenes Ereignis ohne Abschlusszeit blockiert",
  { record: { ...processed, processedAt: null } },
  503, ["verify", "register", "checkLock"]
);

await test(
  "Belegte Ereignisreservierung blockiert",
  { claimBlocked: true },
  503, ["verify", "register", "claim"]
);

const processingCalls = [
  "verify", "register", "claim", "process",
];

await test(
  "Erfolgreiche Verarbeitung bestaetigt",
  {},
  200, [...processingCalls, "confirm", "checkLock"]
);

await test(
  "Rechnung mit Abonnement korrekt verarbeitet",
  { event: invoice },
  200, [...processingCalls, "confirm", "checkLock"]
);

await test(
  "Fremder Shop ohne Sperre abgeschlossen",
  {
    result: {
      success: true,
      ignored: true,
      lockAcquired: false,
    },
  },
  200,
  [...processingCalls, "complete", "confirm", "checkLock"]
);

await test(
  "Belegte Kundensperre fuehrt zu Fehlerstatus",
  {
    result: {
      success: false,
      reason: "CUSTOMER_SYNC_LOCK_BUSY",
      lockAcquired: false,
    },
  },
  503, [...processingCalls, "fail"]
);

await test(
  "Ungewisser Schreibstatus ohne Freigabe",
  {
    result: {
      success: false,
      reason: "WRITE_OR_COMPLETION_UNCONFIRMED",
      retryAllowed: false,
    },
  },
  503, processingCalls
);

await test(
  "Verarbeitungsfehler vor Kundenbindung",
  { processingFailure: true },
  503, [...processingCalls, "fail"]
);

await test(
  "Gebundenes Ereignis bei Fehler nicht freigegeben",
  { processingFailure: true, boundFailure: true },
  503, [...processingCalls, "fail"]
);

await test(
  "Nicht gespeicherter Abschluss blockiert Erfolg",
  { unconfirmedCompletion: true },
  503, [...processingCalls, "confirm", "checkLock"]
);

await test(
  "Verbliebene Sperre blockiert Erfolg",
  { remainingLock: true },
  503, [...processingCalls, "confirm", "checkLock"]
);

console.log("");
console.log(`Alle ${passed} Webhook-Schnittstellenpruefungen bestanden.`);
