import assert from "node:assert/strict";

import {
  resolveStripeCustomerTagDecision,
} from "../app/services/stripe-webhook-customer.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const customerId = "gid://shopify/Customer/100001";
const now = Date.parse("2026-12-21T12:00:00Z");

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function fixture() {
  const subscriptions = [
    {
      type: "marktblatt",
      customerId,
      stripeSubscriptionId: "sub_100001",
      stripeCustomerId: "cus_100001",
      contractId:
        "gid://shopify/SubscriptionContract/100001",
      package: "Starter",
      status: "ended",
      stripeStatus: "canceled",
      cancelAtPeriodEnd: false,
      currentPeriodStart: "2026-09-18T09:34:20.000Z",
      currentPeriodEnd: "2027-09-18T09:34:20.000Z",
      billingInterval: "year",
    },
    {
      type: "marktblatt",
      customerId,
      stripeSubscriptionId: "sub_100002",
      stripeCustomerId: "cus_100001",
      contractId:
        "gid://shopify/SubscriptionContract/100002",
      package: "Business",
      status: "ended",
      stripeStatus: "canceled",
      cancelAtPeriodEnd: false,
      currentPeriodStart: "2026-10-17T18:14:23.000Z",
      currentPeriodEnd: "2026-11-17T18:14:23.000Z",
      billingInterval: "month",
    },
  ];

  const proofs = subscriptions.map(
    (subscription, index) => ({
      complete: true,
      readOnly: true,
      stripeSubscriptionId:
        subscription.stripeSubscriptionId,
      customerId,
      stripeCustomerId:
        subscription.stripeCustomerId,
      contractId: subscription.contractId,
      package: subscription.package,
      invoiceCount: 1,
      verifiedPaidInvoices: 1,
      verifiedUnpaidInvoices: 0,
      unresolvedInvoices: 0,
      paymentRecordIds: [`pr_10000${index + 1}`],
      paidUntil: "2026-10-17T18:14:23.000Z",
      earliestRemovalAt: "2026-10-31T19:21:38.000Z",
      terminationVerified: true,
      paidPeriodExpired: true,
      removalCandidate: true,
    })
  );

  return {
    overview: {
      complete: true,
      unresolvedSubscriptions: 0,
      customers: [{
        customerId,
        complete: true,
        tagDecision: "remove",
        subscriptions,
      }],
    },
    proofs,
    overviewCalls: 0,
    proofCalls: [],
    refresh: null,
    failProof: false,
    failRefresh: false,
  };
}

function subscriptions(input) {
  return input.overview.customers[0].subscriptions;
}

async function run(input, overrides = {}) {
  return resolveStripeCustomerTagDecision(
    {
      shop,
      customerId,
      stripeSubscriptionId: "sub_100001",
    },
    {
      now,

      async loadOverview() {
        input.overviewCalls++;

        if (input.overviewCalls > 1) {
          if (input.failRefresh) {
            throw new Error("SIMULATED_REFRESH_FAILURE");
          }

          if (input.refresh) {
            const refreshed =
              structuredClone(input.overview);

            input.refresh(refreshed);

            return refreshed;
          }
        }

        return structuredClone(input.overview);
      },

      async loadPaidPeriod(subscriptionId, options) {
        assert.equal(options.now, now);

        input.proofCalls.push(subscriptionId);

        if (input.failProof) {
          throw new Error("SIMULATED_PAYMENT_FAILURE");
        }

        const proof = input.proofs.find(
          entry =>
            entry.stripeSubscriptionId === subscriptionId
        );

        return structuredClone(proof);
      },

      ...overrides,
    }
  );
}

function assertUnchanged(result) {
  assert.equal(result.tagDecision, "unchanged");
  assert.equal(result.customerId, customerId);
  assert.equal(result.shop, shop);
}

await test(
  "Alle beendeten und bezahlten Laufzeiten abgelaufen",
  async () => {
    const input = fixture();
    const result = await run(input);

    assert.equal(result.complete, true);
    assert.equal(result.tagDecision, "remove");
    assert.equal(result.subscriptionCount, 2);
    assert.equal(result.validSubscriptionCount, 0);
    assert.equal(input.overviewCalls, 2);

    assert.deepEqual(input.proofCalls, [
      "sub_100001",
      "sub_100002",
    ]);
  }
);

await test(
  "Aktiver Starter-Vertrag verhindert Entfernung",
  async () => {
    const input = fixture();

    subscriptions(input)[0].status = "valid";
    subscriptions(input)[0].stripeStatus = "active";
    input.overview.customers[0].tagDecision = "add";

    const result = await run(input);

    assert.equal(result.complete, true);
    assert.equal(result.tagDecision, "add");
    assert.equal(result.validSubscriptionCount, 1);
    assert.equal(input.proofCalls.length, 0);
    assert.equal(input.overviewCalls, 1);
  }
);

for (const packageName of [
  "Starter",
  "Business",
  "Professional",
  "Enterprise",
]) {
  await test(
    "Gueltiges Paket " + packageName + " setzt Tag",
    async () => {
      const input = fixture();

      subscriptions(input)[0].package = packageName;
      subscriptions(input)[0].status = "valid";
      subscriptions(input)[0].stripeStatus = "active";
      input.overview.customers[0].tagDecision = "add";

      const result = await run(input);

      assert.equal(result.tagDecision, "add");
      assert.equal(input.proofCalls.length, 0);
    }
  );
}

await test(
  "Vorgemerkte Kuendigung behaelt Tag",
  async () => {
    const input = fixture();

    subscriptions(input)[0].status = "valid";
    subscriptions(input)[0].stripeStatus = "active";
    subscriptions(input)[0].cancelAtPeriodEnd = true;
    input.overview.customers[0].tagDecision = "add";

    assert.equal(
      (await run(input)).tagDecision,
      "add"
    );
  }
);

const invalidCases = [
  [
    "Unvollstaendige Gesamtuebersicht",
    x => x.overview.complete = false
  ],
  [
    "Nicht zugeordnete Abonnements",
    x => x.overview.unresolvedSubscriptions = 1
  ],
  [
    "Fehlender Kunde",
    x => x.overview.customers = []
  ],
  [
    "Doppelter Kunde",
    x => x.overview.customers.push(
      structuredClone(x.overview.customers[0])
    )
  ],
  [
    "Unvollstaendige Kundendaten",
    x => x.overview.customers[0].complete = false
  ],
  [
    "Keine Vertraege",
    x => x.overview.customers[0].subscriptions = []
  ],
  [
    "Fremder Vertragskunde",
    x => subscriptions(x)[0].customerId = "other"
  ],
  [
    "Doppelte Abonnement-ID",
    x => subscriptions(x)[1].stripeSubscriptionId =
      subscriptions(x)[0].stripeSubscriptionId
  ],
  [
    "Fehlendes ausloesendes Abonnement",
    x => subscriptions(x).shift()
  ],
  [
    "Doppelte Vertrags-ID",
    x => subscriptions(x)[1].contractId =
      subscriptions(x)[0].contractId
  ],
  [
    "Ungueltige Vertrags-ID",
    x => subscriptions(x)[0].contractId = "invalid"
  ],
  [
    "Ungueltiger Stripe-Kunde",
    x => subscriptions(x)[0].stripeCustomerId = "invalid"
  ],
  [
    "Nicht abgeschlossener Vertrag",
    x => subscriptions(x)[0].stripeStatus =
      "incomplete_expired"
  ],
  [
    "Unklarer Vertragsstatus",
    x => subscriptions(x)[0].status = "uncertain"
  ],
  [
    "Fehlgeschlagene Zahlung",
    x => {
      subscriptions(x)[0].status = "uncertain";
      subscriptions(x)[0].stripeStatus = "past_due";
    }
  ],
  [
    "Unvollstaendiger Zahlungsnachweis",
    x => x.proofs[0].complete = false
  ],
  [
    "Fehlender Zahlungsnachweis",
    x => x.proofs.shift()
  ],
  [
    "Nicht lesender Zahlungsservice",
    x => x.proofs[0].readOnly = false
  ],
  [
    "Fremder Zahlungskunde",
    x => x.proofs[0].customerId = "other"
  ],
  [
    "Fremder Stripe-Zahlungskunde",
    x => x.proofs[0].stripeCustomerId = "cus_other"
  ],
  [
    "Fremde Vertragszuordnung",
    x => x.proofs[0].contractId =
      "gid://shopify/SubscriptionContract/999"
  ],
  [
    "Abweichendes Paket",
    x => x.proofs[0].package = "Enterprise"
  ],
  [
    "Ungeklaerte Rechnung",
    x => x.proofs[0].unresolvedInvoices = 1
  ],
  [
    "Keine bezahlte Rechnung",
    x => x.proofs[0].verifiedPaidInvoices = 0
  ],
  [
    "Widerspruechliche Rechnungsanzahl",
    x => x.proofs[0].invoiceCount = 2
  ],
  [
    "Fehlende Payment-Record-Liste",
    x => delete x.proofs[0].paymentRecordIds
  ],
  [
    "Fehlender Payment Record",
    x => x.proofs[0].paymentRecordIds = []
  ],
  [
    "Doppelte Payment Records zwischen Vertraegen",
    x => x.proofs[1].paymentRecordIds =
      [...x.proofs[0].paymentRecordIds]
  ],
  [
    "Bezahlte Restlaufzeit",
    x => x.proofs[0].paidPeriodExpired = false
  ],
  [
    "Nicht bestaetigtes Vertragsende",
    x => x.proofs[0].terminationVerified = false
  ],
  [
    "Keine Entfernungsempfehlung",
    x => x.proofs[0].removalCandidate = false
  ],
  [
    "Ungueltiges bezahltes Laufzeitende",
    x => x.proofs[0].paidUntil = "invalid"
  ],
  [
    "Ungueltiger Entfernungszeitpunkt",
    x => x.proofs[0].earliestRemovalAt = "invalid"
  ],
  [
    "Zukuenftige bezahlte Laufzeit",
    x => x.proofs[0].paidUntil =
      "2027-09-18T09:34:20.000Z"
  ],
  [
    "Zukuenftiger Entfernungszeitpunkt",
    x => x.proofs[0].earliestRemovalAt =
      "2027-09-18T09:34:20.000Z"
  ],
  [
    "Entfernung vor bezahltem Laufzeitende",
    x => x.proofs[0].earliestRemovalAt =
      "2026-09-18T09:34:20.000Z"
  ],
  [
    "Exakter Entfernungszeitpunkt",
    x => x.proofs[0].earliestRemovalAt =
      new Date(now).toISOString()
  ],
  [
    "Zahlungs-API nicht erreichbar",
    x => x.failProof = true
  ],
  [
    "Erneute Vertragsabfrage fehlgeschlagen",
    x => x.failRefresh = true
  ],
];

for (const [name, mutate] of invalidCases) {
  await test(
    name + " blockiert Entfernung",
    async () => {
      const input = fixture();

      mutate(input);

      assertUnchanged(await run(input));
    }
  );
}

const refreshCases = [
  [
    "Neuer aktiver Vertrag",
    overview => {
      const customer = overview.customers[0];

      customer.subscriptions.push({
        ...customer.subscriptions[0],
        stripeSubscriptionId: "sub_new",
        contractId:
          "gid://shopify/SubscriptionContract/999",
        status: "valid",
        stripeStatus: "active",
      });

      customer.tagDecision = "add";
    }
  ],
  [
    "Vertrag wieder aktiv",
    overview => {
      const contract =
        overview.customers[0].subscriptions[0];

      contract.status = "valid";
      contract.stripeStatus = "active";
    }
  ],
  [
    "Vertragslaufzeit geaendert",
    overview => {
      overview.customers[0]
        .subscriptions[0].currentPeriodEnd =
          "2028-09-18T09:34:20.000Z";
    }
  ],
  [
    "Vertragskunde geaendert",
    overview => {
      overview.customers[0]
        .subscriptions[0].stripeCustomerId =
          "cus_other";
    }
  ],
  [
    "Vertrag nicht mehr vorhanden",
    overview => {
      overview.customers[0].subscriptions.pop();
    }
  ],
  [
    "Neue ungeklaerte Abonnements",
    overview => {
      overview.unresolvedSubscriptions = 1;
    }
  ],
  [
    "Kunde nicht mehr vollstaendig",
    overview => {
      overview.customers[0].complete = false;
    }
  ],
];

for (const [name, refresh] of refreshCases) {
  await test(
    name + " waehrend Zahlungspruefung blockiert Entfernung",
    async () => {
      const input = fixture();

      input.refresh = refresh;

      assertUnchanged(await run(input));
      assert.equal(input.overviewCalls, 2);
    }
  );
}

await test(
  "Geaenderte Reihenfolge beeinflusst Entscheidung nicht",
  async () => {
    const input = fixture();

    input.refresh = overview => {
      overview.customers[0].subscriptions.reverse();
    };

    const result = await run(input);

    assert.equal(result.tagDecision, "remove");
  }
);

await test(
  "Ungueltiger Pruefzeitpunkt blockiert Entfernung",
  async () => {
    const result = await run(fixture(), {
      now: NaN,
    });

    assertUnchanged(result);
  }
);

console.log("");
console.log(
  `Alle ${passed} Kundenentscheidungspruefungen bestanden.`
);
