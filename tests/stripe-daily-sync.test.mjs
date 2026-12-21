import assert from "node:assert/strict";

import {
  runStripeDailySync,
} from "../app/services/stripe-daily-sync.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const customerId = "gid://shopify/Customer/100001";
const stripeSubscriptionId = "sub_100001";

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function fixture(options = {}) {
  const decision = options.decision ?? "add";

  const state = {
    tagPresent: options.tagPresent ?? false,
    writes: 0,
    stripeReads: 0,
  };

  const env = {
    STRIPE_DAILY_SYNC_ENABLED: "true",
    STRIPE_CUSTOMER_TAG_WRITES_ENABLED: "true",
    STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED: "true",
    STRIPE_WEBHOOK_ENABLED: "false",
    ...options.env,
  };

  const customer = {
    customerId,
    stripeSubscriptionId,
    complete: true,
    tagDecision: decision,
    subscriptionCount: 1,
    validSubscriptionCount: decision === "add" ? 1 : 0,
  };

  const input = {
    env,
    dryRun: options.dryRun ?? false,

    db: {
      async $transaction(operation) {
        return operation({
          async $queryRaw() {
            return [{
              acquired: options.lockAvailable !== false,
            }];
          },

          stripeCustomerSyncLock: {
            async findUnique() {
              return null;
            },
          },
        });
      },
    },

    async loadAdmin(requestedShop) {
      assert.equal(requestedShop, shop);

      return {
        async graphql() {
          throw new Error("REAL_API_CALL_FORBIDDEN");
        },
      };
    },

    async plan() {
      state.stripeReads++;

      return {
        success: options.complete !== false,
        complete: options.complete !== false,
        readOnly: true,
        writeCount: 0,
        customers: [customer],
      };
    },

    async resolveCustomer(id) {
      assert.equal(id, stripeSubscriptionId);

      return {
        type: "marktblatt",
        shop,
        customerId,
        stripeSubscriptionId,
      };
    },

    async resolveDecision() {
      return {
        ...customer,
        shop,
      };
    },

    async applyTag(args) {
      assert.equal(args.customerId, customerId);
      assert.equal(args.shop, shop);
      assert.equal(args.complete, true);

      const expected = args.decision === "add";
      const changed = state.tagPresent !== expected;

      if (args.dryRun) {
        return {
          success: true,
          changed: false,
          wouldChange: changed,
          decision: args.decision,
          tagPresent: state.tagPresent,
        };
      }

      if (changed) {
        state.writes++;
        state.tagPresent = expected;
      }

      return {
        success: true,
        changed,
        decision: args.decision,
        tagPresent: state.tagPresent,
      };
    },
  };

  return {
    state,
    run: () => runStripeDailySync(input),
  };
}

await test("Gueltiger Vertrag setzt Kunden-Tag", async () => {
  const mock = fixture();
  const result = await mock.run();

  assert.equal(result.success, true);
  assert.equal(result.added, 1);
  assert.equal(mock.state.tagPresent, true);
  assert.equal(mock.state.writes, 1);
});

await test("Vorhandener Tag bleibt unveraendert", async () => {
  const mock = fixture({ tagPresent: true });
  const result = await mock.run();

  assert.equal(result.success, true);
  assert.equal(result.unchanged, 1);
  assert.equal(mock.state.writes, 0);
});

await test("Bestaetigte Entfernung erfolgreich", async () => {
  const mock = fixture({
    decision: "remove",
    tagPresent: true,
  });

  const result = await mock.run();

  assert.equal(result.success, true);
  assert.equal(result.removed, 1);
  assert.equal(mock.state.tagPresent, false);
  assert.equal(mock.state.writes, 1);
});

await test("Fehlende Entfernungsfreigabe behaelt Tag", async () => {
  const mock = fixture({
    decision: "remove",
    tagPresent: true,
    env: {
      STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED: "false",
    },
  });

  const result = await mock.run();

  assert.equal(result.skipped, 1);
  assert.equal(mock.state.tagPresent, true);
  assert.equal(mock.state.writes, 0);
});

await test("Unvollstaendige Daten blockieren Aenderungen", async () => {
  const mock = fixture({ complete: false });
  const result = await mock.run();

  assert.equal(result.success, false);
  assert.equal(result.reason, "SYNC_INCOMPLETE");
  assert.equal(mock.state.writes, 0);
});

await test("Fehlende Schreibfreigabe blockiert Abgleich", async () => {
  const mock = fixture({
    env: {
      STRIPE_CUSTOMER_TAG_WRITES_ENABLED: "false",
    },
  });

  const result = await mock.run();

  assert.equal(result.success, false);
  assert.equal(result.reason, "DAILY_SYNC_DISABLED");
  assert.equal(mock.state.stripeReads, 0);
  assert.equal(mock.state.writes, 0);
});

await test("Paralleler Vertragsabgleich blockiert", async () => {
  const mock = fixture({ lockAvailable: false });
  const result = await mock.run();

  assert.equal(result.success, false);
  assert.equal(result.reason, "SYNC_BUSY");
  assert.equal(mock.state.stripeReads, 0);
  assert.equal(mock.state.writes, 0);
});

await test("Lesender Pruefmodus veraendert keine Tags", async () => {
  const mock = fixture({
    dryRun: true,
    env: {
      STRIPE_DAILY_SYNC_ENABLED: "false",
      STRIPE_CUSTOMER_TAG_WRITES_ENABLED: "false",
    },
  });

  const result = await mock.run();

  assert.equal(result.success, true);
  assert.equal(result.wouldAdd, 1);
  assert.equal(result.added, 0);
  assert.equal(mock.state.tagPresent, false);
  assert.equal(mock.state.writes, 0);
});

console.log("");
console.log(`Alle ${passed} Vertragsabgleich-Integrationstests bestanden.`);
