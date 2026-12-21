import assert from "node:assert/strict";

import {
  evaluateStripeInvoicePaidPeriod,
  evaluateStripePaidPeriods,
} from "../app/services/stripe-paid-period.server.js";

const now = Date.parse("2026-12-21T12:00:00Z");
const seconds = value => Date.parse(value) / 1000;

let passed = 0;

function test(name, operation) {
  operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function fixture() {
  const money = value => ({ value, currency: "eur" });

  return {
    complete: true,
    now,
    subscription: {
      id: "sub_example",
      livemode: true,
      status: "canceled",
      ended_at: seconds("2026-10-31T19:21:38Z"),
      customer: "cus_example",
      metadata: {
        shopify_shop_domain: "0yr6cb-b4.myshopify.com",
        shopify_customer_id: "gid://shopify/Customer/100001",
      },
      items: {
        has_more: false,
        data: [{ id: "si_example" }],
      },
    },
    invoice: {
      id: "in_example",
      livemode: true,
      customer: "cus_example",
      parent: {
        type: "subscription_details",
        subscription_details: {
          subscription: "sub_example",
        },
      },
      status: "paid",
      currency: "eur",
      total: 16990,
      amount_due: 16990,
      amount_paid: 16990,
      amount_remaining: 0,
      starting_balance: 0,
      ending_balance: 0,
      pre_payment_credit_notes_amount: 0,
      post_payment_credit_notes_amount: 0,
      status_transitions: {
        paid_at: seconds("2026-09-17T18:14:24Z"),
      },
    },
    lines: [{
      id: "il_example",
      livemode: true,
      invoice: "in_example",
      parent: {
        type: "subscription_item_details",
        subscription_item_details: {
          subscription: "sub_example",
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
        start: seconds("2026-09-17T18:14:23Z"),
        end: seconds("2026-10-17T18:14:23Z"),
      },
    }],
    payments: [
      {
        id: "inpay_example",
        invoice: "in_example",
        livemode: true,
        currency: "eur",
        status: "paid",
        amount_paid: 16990,
        amount_requested: 16990,
        payment: {
          type: "payment_record",
          payment_record: "pr_example",
        },
      },
      {
        id: "inpay_canceled",
        invoice: "in_example",
        livemode: true,
        currency: "eur",
        status: "canceled",
        amount_paid: null,
        amount_requested: 16990,
        payment: {
          type: "payment_intent",
          payment_intent: "pi_example",
        },
      },
    ],
    paymentRecords: [{
      id: "pr_example",
      object: "payment_record",
      livemode: true,
      customer_details: {
        customer: "cus_example",
      },
      payment_method_details: {
        type: "custom",
      },
      amount_requested: money(16990),
      amount_authorized: money(16990),
      amount_guaranteed: money(16990),
      amount_refunded: money(0),
      amount_canceled: money(0),
      amount_failed: money(0),
    }],
    creditNotes: [],
  };
}

function unpaidFixture() {
  const input = fixture();

  input.invoice.status = "open";
  input.invoice.amount_paid = 0;
  input.invoice.amount_remaining = 16990;
  input.invoice.status_transitions.paid_at = null;

  input.payments[0].status = "open";
  input.payments[0].amount_paid = null;
  input.payments[1].status = "open";

  input.paymentRecords[0].amount_authorized.value = 0;
  input.paymentRecords[0].amount_guaranteed.value = 0;

  input.lines[0].period = {
    start: seconds("2026-10-17T18:14:23Z"),
    end: seconds("2026-11-17T18:14:23Z"),
  };

  return input;
}

function aggregate(input, results, options = {}) {
  return evaluateStripePaidPeriods({
    subscription: input.subscription,
    invoiceResults: results,
    complete: true,
    now,
    ...options,
  });
}

test("Vollstaendig bezahlte Rechnung anerkannt", () => {
  const result = evaluateStripeInvoicePaidPeriod(fixture());

  assert.equal(result.complete, true);
  assert.equal(result.paid, true);
  assert.equal(
    result.paidUntil,
    "2026-10-17T18:14:23.000Z"
  );
});

test("Offene Rechnung verlaengert bezahlte Laufzeit nicht", () => {
  const result = evaluateStripeInvoicePaidPeriod(unpaidFixture());

  assert.equal(result.complete, true);
  assert.equal(result.paid, false);
  assert.equal(result.paidUntil, null);
});

const invalidCases = [
  ["Unvollstaendige Abfrage", x => x.complete = false],
  ["Testabonnement", x => x.subscription.livemode = false],
  ["Fremder Shop", x => x.subscription.metadata.shopify_shop_domain = "other"],
  ["Ungueltiger Kunde", x => x.subscription.metadata.shopify_customer_id = "other"],
  ["Fremder Rechnungskunde", x => x.invoice.customer = "cus_other"],
  ["Fremdes Rechnungsabonnement", x => x.invoice.parent.subscription_details.subscription = "sub_other"],
  ["Widerspruechliches Rechnungsabonnement", x => x.invoice.subscription = "sub_other"],
  ["Testrechnung", x => x.invoice.livemode = false],
  ["Teilzahlung", x => x.invoice.amount_paid = 100],
  ["Offener Restbetrag", x => x.invoice.amount_remaining = 100],
  ["Nullrechnung", x => x.invoice.total = 0],
  ["Abweichender Rechnungsbetrag", x => x.invoice.amount_due = 100],
  ["Fehlender Zahlungszeitpunkt", x => x.invoice.status_transitions.paid_at = null],
  ["Zukuenftiger Zahlungszeitpunkt", x => x.invoice.status_transitions.paid_at = now / 1000 + 1],
  ["Vorhandenes Guthaben", x => x.invoice.starting_balance = -100],
  ["Gutschrift vor Zahlung", x => x.invoice.pre_payment_credit_notes_amount = 100],
  ["Gutschrift nach Zahlung", x => x.invoice.post_payment_credit_notes_amount = 100],
  ["Gutschriften vorhanden", x => x.creditNotes.push({ id: "cn_example" })],
  ["Gutschriften nicht geladen", x => x.creditNotes = null],
  ["Fehlende Rechnungsposition", x => x.lines = []],
  ["Mehrere Rechnungspositionen", x => x.lines.push(structuredClone(x.lines[0]))],
  ["Fremde Rechnungsposition", x => x.lines[0].invoice = "in_other"],
  ["Fremde Abonnementposition", x => x.lines[0].parent.subscription_item_details.subscription_item = "si_other"],
  ["Anteilige Abrechnung", x => x.lines[0].parent.subscription_item_details.proration = true],
  ["Rabatt", x => x.lines[0].discount_amounts = [{ amount: 100 }]],
  ["Steuergutschrift", x => x.lines[0].pretax_credit_amounts = [{ amount: 100 }]],
  ["Abweichende Menge", x => x.lines[0].quantity = 2],
  ["Abweichende Dezimalmenge", x => x.lines[0].quantity_decimal = "1.5"],
  ["Abweichende Positionswaehrung", x => x.lines[0].currency = "usd"],
  ["Fehlendes Periodenende", x => x.lines[0].period.end = null],
  ["Ungueltiger Leistungszeitraum", x => x.lines[0].period.end = x.lines[0].period.start],
  ["Fehlende Rechnungszahlungen", x => x.payments = []],
  ["Doppelte Rechnungszahlung", x => x.payments.push(structuredClone(x.payments[0]))],
  ["Fremde Rechnungszahlung", x => x.payments[0].invoice = "in_other"],
  ["Abweichende Zahlungswaehrung", x => x.payments[0].currency = "usd"],
  ["Abweichender Zahlungsbetrag", x => x.payments[0].amount_paid = 100],
  ["Unbekannter Zahlungsstatus", x => x.payments[0].status = "unknown"],
  ["Nicht unterstuetzter Zahlungstyp", x => x.payments[0].payment.type = "payment_intent"],
  ["Fehlender Payment Record", x => x.paymentRecords = []],
  ["Fremder Payment Record", x => x.paymentRecords[0].id = "pr_other"],
  ["Test-Payment-Record", x => x.paymentRecords[0].livemode = false],
  ["Fremder Zahlungskunde", x => x.paymentRecords[0].customer_details.customer = "cus_other"],
  ["Fehlende Zahlungsgarantie", x => x.paymentRecords[0].amount_guaranteed.value = 0],
  ["Abweichende Record-Waehrung", x => x.paymentRecords[0].amount_guaranteed.currency = "usd"],
  ["Teilweise Erstattung", x => x.paymentRecords[0].amount_refunded.value = 100],
  ["Vollstaendige Erstattung", x => x.paymentRecords[0].amount_refunded.value = 16990],
  ["Fehlende Erstattungsdaten", x => delete x.paymentRecords[0].amount_refunded],
  ["Stornierter Zahlungsbetrag", x => x.paymentRecords[0].amount_canceled.value = 100],
  ["Fehlgeschlagener Zahlungsbetrag", x => x.paymentRecords[0].amount_failed.value = 100],
];

for (const [name, mutate] of invalidCases) {
  test(name + " blockiert Zahlungsnachweis", () => {
    const input = fixture();

    mutate(input);

    const result = evaluateStripeInvoicePaidPeriod(input);

    assert.equal(result.complete, false);
    assert.equal(result.paidUntil, null);
  });
}

test("Offene Rechnung mit Zahlungsgarantie bleibt unklar", () => {
  const input = unpaidFixture();

  input.paymentRecords[0].amount_guaranteed.value = 16990;

  assert.equal(
    evaluateStripeInvoicePaidPeriod(input).complete,
    false
  );
});

test("Bezahlte und offene Rechnung korrekt zusammengefasst", () => {
  const input = fixture();

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
    evaluateStripeInvoicePaidPeriod(unpaidFixture()),
  ]);

  assert.equal(result.complete, true);
  assert.equal(
    result.paidUntil,
    "2026-10-17T18:14:23.000Z"
  );
  assert.equal(
    result.earliestRemovalAt,
    "2026-10-31T19:21:38.000Z"
  );
  assert.equal(result.removalCandidate, true);
});

test("Bezahlte Restlaufzeit verhindert Entfernung", () => {
  const input = fixture();

  input.lines[0].period.end =
    seconds("2027-01-17T18:14:23Z");

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
  ]);

  assert.equal(result.complete, true);
  assert.equal(result.paidPeriodExpired, false);
  assert.equal(result.removalCandidate, false);
});

test("Aktiver Vertrag verhindert Entfernung", () => {
  const input = fixture();

  input.subscription.status = "active";
  input.subscription.ended_at = null;

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
  ]);

  assert.equal(result.terminationVerified, false);
  assert.equal(result.removalCandidate, false);
});

test("Fehlendes Vertragsende verhindert Entfernung", () => {
  const input = fixture();

  input.subscription.ended_at = null;

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
  ]);

  assert.equal(result.removalCandidate, false);
});

test("Zukuenftiges Vertragsende verhindert Entfernung", () => {
  const input = fixture();

  input.subscription.ended_at = now / 1000 + 3600;

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
  ]);

  assert.equal(result.removalCandidate, false);
});

test("Unvollstaendige Rechnungshistorie blockiert Entfernung", () => {
  const input = fixture();

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
  ], {
    complete: false,
  });

  assert.equal(result.complete, false);
  assert.notEqual(result.removalCandidate, true);
});

test("Ungeklaerte Rechnung blockiert Entfernung", () => {
  const input = fixture();

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
    { complete: false },
  ]);

  assert.equal(result.complete, false);
  assert.notEqual(result.removalCandidate, true);
});

test("Nur unbezahlte Rechnungen ergeben keinen Zahlungsnachweis", () => {
  const input = unpaidFixture();

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
  ]);

  assert.equal(result.complete, false);
  assert.notEqual(result.removalCandidate, true);
});

test("Leere Rechnungshistorie blockiert Entfernung", () => {
  const result = aggregate(fixture(), []);

  assert.equal(result.complete, false);
});

test("Spaetestes bezahltes Laufzeitende ist massgeblich", () => {
  const input = fixture();
  const second = fixture();

  second.lines[0].period.end =
    seconds("2027-02-17T18:14:23Z");

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
    evaluateStripeInvoicePaidPeriod(second),
  ]);

  assert.equal(
    result.paidUntil,
    "2027-02-17T18:14:23.000Z"
  );
  assert.equal(result.removalCandidate, false);
});

test("Exakter Endzeitpunkt entfernt Tag noch nicht", () => {
  const input = fixture();

  const result = aggregate(input, [
    evaluateStripeInvoicePaidPeriod(input),
  ], {
    now: input.subscription.ended_at * 1000,
  });

  assert.equal(result.removalCandidate, false);
});

console.log("");
console.log(`Alle ${passed} Zahlungslogikpruefungen bestanden.`);
