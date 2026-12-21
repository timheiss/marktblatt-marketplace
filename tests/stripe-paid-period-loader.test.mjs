import assert from "node:assert/strict";

import {
  loadStripePaidPeriod,
} from "../app/services/stripe-paid-period-loader.server.js";

const shop = "0yr6cb-b4.myshopify.com";
const now = Date.parse("2026-12-21T12:00:00Z");
const seconds = value => Date.parse(value) / 1000;
const money = value => ({ value, currency: "eur" });

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function fixture() {
  const subscription = {
    id: "sub_example",
    livemode: true,
    status: "canceled",
    ended_at: seconds("2026-10-31T19:21:38Z"),
    customer: "cus_example",
    metadata: {
      shopify_shop_domain: shop,
      shopify_customer_id: "gid://shopify/Customer/100001",
    },
    items: {
      has_more: false,
      data: [{ id: "si_example" }],
    },
  };

  function createInvoice(suffix, paid, start, end) {
    const invoiceId = `in_example${suffix}`;
    const recordId = `pr_example${suffix}`;

    return {
      invoice: {
        id: invoiceId,
        livemode: true,
        customer: subscription.customer,
        parent: {
          type: "subscription_details",
          subscription_details: {
            subscription: subscription.id,
          },
        },
        status: paid ? "paid" : "open",
        currency: "eur",
        total: 16990,
        amount_due: 16990,
        amount_paid: paid ? 16990 : 0,
        amount_remaining: paid ? 0 : 16990,
        starting_balance: 0,
        ending_balance: 0,
        pre_payment_credit_notes_amount: 0,
        post_payment_credit_notes_amount: 0,
        status_transitions: {
          paid_at: paid ? seconds(start) + 1 : null,
        },
      },
      lines: [{
        id: `il_example${suffix}`,
        livemode: true,
        invoice: invoiceId,
        parent: {
          type: "subscription_item_details",
          subscription_item_details: {
            subscription: subscription.id,
            subscription_item: "si_example",
            proration: false,
            proration_details: null,
          },
        },
        currency: "eur",
        amount: 16990,
        quantity: 1,
        discount_amounts: [],
        pretax_credit_amounts: [],
        period: {
          start: seconds(start),
          end: seconds(end),
        },
      }],
      payments: [
        {
          id: `inpay_record${suffix}`,
          invoice: invoiceId,
          livemode: true,
          currency: "eur",
          status: paid ? "paid" : "open",
          amount_paid: paid ? 16990 : null,
          amount_requested: 16990,
          payment: {
            type: "payment_record",
            payment_record: recordId,
          },
        },
        {
          id: `inpay_intent${suffix}`,
          invoice: invoiceId,
          livemode: true,
          currency: "eur",
          status: paid ? "canceled" : "open",
          amount_paid: null,
          amount_requested: 16990,
          payment: {
            type: "payment_intent",
            payment_intent: `pi_example${suffix}`,
          },
        },
      ],
      record: {
        id: recordId,
        object: "payment_record",
        livemode: true,
        customer_details: {
          customer: subscription.customer,
        },
        payment_method_details: {
          type: "custom",
        },
        amount_requested: money(16990),
        amount_authorized: money(paid ? 16990 : 0),
        amount_guaranteed: money(paid ? 16990 : 0),
        amount_refunded: money(0),
        amount_canceled: money(0),
        amount_failed: money(0),
      },
      creditNotes: [],
    };
  }

  return {
    subscription,
    classification: {
      type: "marktblatt",
      stripeSubscriptionId: subscription.id,
      customerId:
        subscription.metadata.shopify_customer_id,
      package: "Business",
    },
    records: [
      createInvoice(
        "A",
        true,
        "2026-09-17T18:14:23Z",
        "2026-10-17T18:14:23Z"
      ),
      createInvoice(
        "B",
        false,
        "2026-10-17T18:14:23Z",
        "2026-11-17T18:14:23Z"
      ),
    ],
    failAt: null,
    calls: [],
  };
}

function dependencies(input) {
  function check(name) {
    input.calls.push(name);

    if (input.failAt === name) {
      throw new Error("SIMULATED_API_FAILURE");
    }
  }

  function find(invoiceId) {
    const record = input.records.find(
      row => row.invoice.id === invoiceId
    );

    assert.ok(record);

    return record;
  }

  async function* iterate(name, records) {
    check(name);

    for (const record of records) {
      await Promise.resolve();
      yield structuredClone(record);

      if (input.failAt === name + ":partial") {
        throw new Error("SIMULATED_PAGINATION_FAILURE");
      }
    }
  }

  const stripe = {
    invoices: {
      list(params) {
        assert.equal(
          params.subscription,
          input.subscription.id
        );
        assert.equal(params.limit, 100);

        return iterate(
          "invoices",
          input.records.map(row => row.invoice)
        );
      },

      listLineItems(invoiceId, params) {
        assert.equal(params.limit, 100);

        return iterate(
          "lines",
          find(invoiceId).lines
        );
      },
    },

    invoicePayments: {
      list(params) {
        assert.equal(params.limit, 100);

        return iterate(
          "payments",
          find(params.invoice).payments
        );
      },
    },

    creditNotes: {
      list(params) {
        assert.equal(params.limit, 100);

        return iterate(
          "creditNotes",
          find(params.invoice).creditNotes
        );
      },
    },

    paymentRecords: {
      async retrieve(recordId) {
        check("paymentRecord");

        const row = input.records.find(
          row => row.payments.some(
            payment =>
              payment.payment?.payment_record === recordId
          )
        );

        assert.ok(row);

        return structuredClone(row.record);
      },
    },
  };

  return {
    now,

    getClient() {
      check("client");
      return stripe;
    },

    async loadSubscription(subscriptionId) {
      check("subscription");

      assert.equal(subscriptionId, "sub_example");

      return structuredClone(input.subscription);
    },

    async classifySubscription() {
      check("classification");

      return structuredClone(input.classification);
    },
  };
}

async function run(input, options = {}) {
  return loadStripePaidPeriod(
    "sub_example",
    {
      ...dependencies(input),
      ...options,
    }
  );
}

function assertBlocked(result) {
  assert.equal(result.complete, false);
  assert.notEqual(result.removalCandidate, true);
  assert.equal(result.paidUntil, null);
  assert.equal(result.readOnly, true);
}

await test(
  "Bezahlte und offene Rechnung vollstaendig ausgewertet",
  async () => {
    const input = fixture();
    const result = await run(input);

    assert.equal(result.complete, true);
    assert.equal(result.invoiceCount, 2);
    assert.equal(result.verifiedPaidInvoices, 1);
    assert.equal(result.verifiedUnpaidInvoices, 1);
    assert.equal(result.unresolvedInvoices, 0);
    assert.equal(result.readOnly, true);
    assert.equal(result.removalCandidate, true);

    assert.equal(
      result.paidUntil,
      "2026-10-17T18:14:23.000Z"
    );

    assert.equal(
      result.earliestRemovalAt,
      "2026-10-31T19:21:38.000Z"
    );
  }
);

await test(
  "Alle erforderlichen Schnittstellen aufgerufen",
  async () => {
    const input = fixture();

    await run(input);

    for (const name of [
      "lines",
      "payments",
      "creditNotes",
      "paymentRecord",
    ]) {
      assert.equal(
        input.calls.filter(call => call === name).length,
        2
      );
    }
  }
);

await test(
  "Aktives Abonnement verhindert Entfernung",
  async () => {
    const input = fixture();

    input.subscription.status = "active";
    input.subscription.ended_at = null;

    const result = await run(input);

    assert.equal(result.complete, true);
    assert.equal(result.removalCandidate, false);
  }
);

await test(
  "Bezahlte Restlaufzeit verhindert Entfernung",
  async () => {
    const input = fixture();

    input.records[0].lines[0].period.end =
      seconds("2027-01-17T18:14:23Z");

    const result = await run(input);

    assert.equal(result.complete, true);
    assert.equal(result.removalCandidate, false);
  }
);

await test(
  "Ungueltige Abonnement-ID ohne API-Aufruf abgelehnt",
  async () => {
    const input = fixture();

    const result = await loadStripePaidPeriod(
      "invalid",
      dependencies(input)
    );

    assertBlocked(result);
    assert.equal(input.calls.length, 0);
  }
);

const invalidCases = [
  [
    "Testabonnement",
    x => x.subscription.livemode = false
  ],
  [
    "Fremder Shop",
    x => x.subscription.metadata.shopify_shop_domain = "other"
  ],
  [
    "Abweichende Abonnement-ID",
    x => x.subscription.id = "sub_other"
  ],
  [
    "Unbekanntes Paket",
    x => x.classification.type = "uncertain"
  ],
  [
    "Abweichende Paketzuordnung",
    x => x.classification.stripeSubscriptionId = "sub_other"
  ],
  [
    "Abweichende Kundenzuordnung",
    x => x.classification.customerId = "other"
  ],
  [
    "Keine Rechnungen",
    x => x.records = []
  ],
  [
    "Doppelte Rechnung",
    x => x.records.push(structuredClone(x.records[0]))
  ],
  [
    "Testrechnung",
    x => x.records[0].invoice.livemode = false
  ],
  [
    "Fremder Rechnungskunde",
    x => x.records[0].invoice.customer = "cus_other"
  ],
  [
    "Fremdes Rechnungsabonnement",
    x => x.records[0].invoice.parent.subscription_details.subscription = "sub_other"
  ],
  [
    "Doppelte Rechnungsposition",
    x => x.records[0].lines.push(
      structuredClone(x.records[0].lines[0])
    )
  ],
  [
    "Doppelte Rechnungszahlung",
    x => x.records[0].payments.push(
      structuredClone(x.records[0].payments[0])
    )
  ],
  [
    "Fremde Rechnungszahlung",
    x => x.records[0].payments[0].invoice = "in_other"
  ],
  [
    "Testzahlung",
    x => x.records[0].payments[0].livemode = false
  ],
  [
    "Fehlende Payment-Record-ID",
    x => delete x.records[0].payments[0].payment.payment_record
  ],
  [
    "Mehrfach verwendeter Payment Record",
    x => x.records[1].payments[0].payment.payment_record =
      x.records[0].record.id
  ],
  [
    "Abweichende Payment-Record-ID",
    x => x.records[0].record.id = "pr_other"
  ],
  [
    "Test-Payment-Record",
    x => x.records[0].record.livemode = false
  ],
  [
    "Fremder Payment-Record-Objekttyp",
    x => x.records[0].record.object = "other"
  ],
  [
    "Gemeldete Erstattung",
    x => x.records[0].record.amount_refunded.value = 100
  ],
  [
    "Vorhandene Gutschrift",
    x => x.records[0].creditNotes.push({
      id: "cn_example",
      invoice: x.records[0].invoice.id,
      livemode: true,
    })
  ],
  [
    "Fremde Gutschrift",
    x => x.records[0].creditNotes.push({
      id: "cn_example",
      invoice: "in_other",
      livemode: true,
    })
  ],
  [
    "Nur unbezahlte Rechnung",
    x => x.records.shift()
  ],
];

for (const [name, mutate] of invalidCases) {
  await test(name + " blockiert Entfernung", async () => {
    const input = fixture();

    mutate(input);

    assertBlocked(await run(input));
  });
}

for (const endpoint of [
  "subscription",
  "classification",
  "client",
  "invoices",
  "lines",
  "payments",
  "creditNotes",
  "paymentRecord",
  "invoices:partial",
  "lines:partial",
  "payments:partial",
]) {
  await test(
    "API-Fehler bei " + endpoint + " blockiert Entfernung",
    async () => {
      const input = fixture();

      input.failAt = endpoint;

      assertBlocked(await run(input));
    }
  );
}

await test(
  "Rechnungslimit verhindert unvollstaendige Auswertung",
  async () => {
    const input = fixture();

    const original = input.records[0];

    input.records = Array.from(
      { length: 501 },
      (_, index) => {
        const row = structuredClone(original);

        row.invoice.id = `in_limit${index}`;

        return row;
      }
    );

    assertBlocked(await run(input));
  }
);

await test(
  "Erweiterte Zahlungsart wird nicht ungeprueft akzeptiert",
  async () => {
    const input = fixture();

    input.records[0].payments[0].payment = {
      type: "payment_intent",
      payment_intent: "pi_example",
    };

    assertBlocked(await run(input));
  }
);

await test(
  "Ungeklaerte Rechnung liefert Diagnosegrund",
  async () => {
    const input = fixture();

    input.records[0].record.amount_refunded.value = 100;

    const result = await run(input);

    assertBlocked(result);
    assert.equal(result.unresolvedInvoices, 1);

    assert.ok(
      result.unresolvedReasons.includes(
        "PAYMENT_RECORD_ADJUSTED"
      )
    );
  }
);

console.log("");
console.log(
  `Alle ${passed} Zahlungsabrufpruefungen bestanden.`
);
