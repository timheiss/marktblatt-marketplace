import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  prepareStripeEventRecovery,
} from "../app/services/stripe-webhook-resume.server.js";

const now = Date.now();
const eventId = "evt_100001";
const customerId = "gid://shopify/Customer/100001";
const processingToken = randomUUID();

const base = {
  eventId,
  eventType: "customer.subscription.updated",
  stripeSubscriptionId: "sub_100001",
  customerId,
  status: "processing",
  attempts: 1,
  processingToken,
  processingStartedAt: new Date(now - 1200000),
  updatedAt: new Date(now - 1200000),
};

const matchingLock = {
  eventId,
  customerId,
  processingToken,
};

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function createMock({
  overrides = {},
  lock = matchingLock,
  lockFailure = false,
} = {}) {
  const calls = [];

  const db = {
    stripeWebhookEvent: {
      async findUnique() {
        calls.push("event");
        return { ...base, ...overrides };
      },
    },

    stripeCustomerSyncLock: {
      async findUnique({ where }) {
        calls.push("lock");
        assert.equal(where.eventId, eventId);

        if (lockFailure) {
          throw new Error("LOCK_READ_FAILED");
        }

        return lock;
      },
    },
  };

  return {
    calls,
    run() {
      return prepareStripeEventRecovery(
        db,
        eventId,
        { now }
      );
    },
  };
}

await test(
  "Intakte Kundensperre erkannt",
  async () => {
    const result = await createMock().run();

    assert.equal(result.lockState, "matched");
    assert.equal(result.recoveryCandidate, true);
    assert.equal(result.canResume, false);
    assert.equal(result.readOnly, true);
  }
);

await test(
  "Ungebundenes Ereignis ohne Sperre erkannt",
  async () => {
    const result = await createMock({
      overrides: { customerId: null },
      lock: null,
    }).run();

    assert.equal(result.lockState, "unbound");
    assert.equal(result.canResume, false);
  }
);

await test(
  "Fehlende Kundensperre erkannt",
  async () => {
    const result = await createMock({
      lock: null,
    }).run();

    assert.equal(result.lockState, "missing");
    assert.equal(result.requiresManualReview, true);
    assert.equal(result.canResume, false);
  }
);

for (const [name, options] of [
  [
    "Abweichender Sperrtoken erkannt",
    {
      lock: {
        ...matchingLock,
        processingToken: randomUUID(),
      },
    },
  ],
  [
    "Abweichender Sperrkunde erkannt",
    {
      lock: {
        ...matchingLock,
        customerId: "gid://shopify/Customer/999999",
      },
    },
  ],
  [
    "Abweichendes Sperrereignis erkannt",
    {
      lock: {
        ...matchingLock,
        eventId: "evt_other",
      },
    },
  ],
  [
    "Sperre ohne Kundenbindung erkannt",
    {
      overrides: { customerId: null },
    },
  ],
]) {
  await test(name, async () => {
    const result = await createMock(options).run();

    assert.equal(result.lockState, "conflict");
    assert.equal(result.requiresManualReview, true);
    assert.equal(result.recoveryCandidate, false);
    assert.equal(result.canResume, false);
  });
}

await test(
  "Fehlerhafte Sperrabfrage verhindert Wiederherstellung",
  async () => {
    await assert.rejects(
      () => createMock({ lockFailure: true }).run(),
      /LOCK_READ_FAILED/
    );
  }
);

await test(
  "Zu junges Ereignis bleibt blockiert",
  async () => {
    const mock = createMock({
      overrides: {
        updatedAt: new Date(now - 60000),
      },
    });

    const result = await mock.run();

    assert.equal(result.canResume, false);
    assert.equal(result.reason, "RECOVERY_TOO_EARLY");
    assert.deepEqual(mock.calls, ["event"]);
  }
);

await test(
  "Versuchsgrenze verhindert Wiederaufnahme",
  async () => {
    const result = await createMock({
      overrides: { attempts: 10 },
    }).run();

    assert.equal(result.canResume, false);
    assert.equal(result.reason, "ATTEMPT_LIMIT_REACHED");
  }
);

await test(
  "Diagnose enthaelt keinen Verarbeitungstoken",
  async () => {
    const result = await createMock().run();

    assert.equal("processingToken" in result, false);
    assert.equal(
      JSON.stringify(result).includes(processingToken),
      false
    );
  }
);

console.log("");
console.log(
  `Alle ${passed} Stripe-Wiederherstellungspruefungen bestanden.`
);
