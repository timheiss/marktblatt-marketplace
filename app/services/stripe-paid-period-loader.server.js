import {
  getStripeClient,
  retrieveStripeSubscription,
} from "./stripe-api.server.js";

import {
  classifyStripeSubscription,
} from "./stripe-subscription.server.js";

import {
  evaluateStripeInvoicePaidPeriod,
  evaluateStripePaidPeriods,
} from "./stripe-paid-period.server.js";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

const MAX_INVOICES = 500;
const MAX_LINES = 500;
const MAX_PAYMENTS = 500;
const MAX_CREDIT_NOTES = 500;

function objectId(value) {
  return typeof value === "string"
    ? value
    : value?.id ?? null;
}

function uncertain(reason) {
  return {
    complete: false,
    paidUntil: null,
    removalCandidate: false,
    readOnly: true,
    reason,
  };
}

async function collectRecords(iterator, maximum) {
  const records = [];
  const seen = new Set();

  for await (const record of iterator) {
    if (
      typeof record?.id !== "string" ||
      !record.id ||
      seen.has(record.id)
    ) {
      throw new Error("INVALID_OR_DUPLICATE_RECORD");
    }

    seen.add(record.id);
    records.push(record);

    if (records.length > maximum) {
      throw new Error("RECORD_LIMIT_EXCEEDED");
    }
  }

  return records;
}

export async function loadStripePaidPeriod(
  subscriptionId,
  {
    now = Date.now(),
    getClient = getStripeClient,
    loadSubscription = retrieveStripeSubscription,
    classifySubscription = classifyStripeSubscription,
  } = {}
) {
  if (
    !/^sub_[A-Za-z0-9]+$/.test(subscriptionId ?? "") ||
    !Number.isFinite(now)
  ) {
    return uncertain("INVALID_REQUEST");
  }

  try {
    const subscription =
      await loadSubscription(subscriptionId);

    if (
      subscription?.id !== subscriptionId ||
      subscription.livemode !== true ||
      subscription.metadata?.shopify_shop_domain !== ALLOWED_SHOP
    ) {
      return uncertain("SUBSCRIPTION_UNRESOLVED");
    }

    const classification =
      await classifySubscription(subscription);

    if (
      classification?.type !== "marktblatt" ||
      classification.stripeSubscriptionId !== subscriptionId ||
      classification.customerId !==
        subscription.metadata?.shopify_customer_id
    ) {
      return uncertain("PACKAGE_UNRESOLVED");
    }

    const stripe = getClient();

    const invoices = await collectRecords(
      stripe.invoices.list({
        subscription: subscriptionId,
        limit: 100,
      }),
      MAX_INVOICES
    );

    if (invoices.length === 0) {
      return uncertain("NO_INVOICES");
    }

    const invoiceResults = [];
    const seenPaymentRecords = new Set();

    for (const invoice of invoices) {
      if (
        invoice.livemode !== true ||
        objectId(invoice.customer) !==
          objectId(subscription.customer) ||
        objectId(
          invoice.parent?.subscription_details?.subscription
        ) !== subscriptionId
      ) {
        return uncertain("INVOICE_IDENTITY_MISMATCH");
      }

      const lines = await collectRecords(
        stripe.invoices.listLineItems(
          invoice.id,
          { limit: 100 }
        ),
        MAX_LINES
      );

      const payments = await collectRecords(
        stripe.invoicePayments.list({
          invoice: invoice.id,
          limit: 100,
        }),
        MAX_PAYMENTS
      );

      const creditNotes = await collectRecords(
        stripe.creditNotes.list({
          invoice: invoice.id,
          limit: 100,
        }),
        MAX_CREDIT_NOTES
      );

      for (const note of creditNotes) {
        if (
          note.livemode !== true ||
          objectId(note.invoice) !== invoice.id
        ) {
          return uncertain("CREDIT_NOTE_IDENTITY_MISMATCH");
        }
      }

      const paymentRecords = [];

      for (const payment of payments) {
        if (
          payment.livemode !== true ||
          objectId(payment.invoice) !== invoice.id
        ) {
          return uncertain("PAYMENT_IDENTITY_MISMATCH");
        }

        if (payment.payment?.type !== "payment_record") {
          continue;
        }

        const recordId = objectId(
          payment.payment.payment_record
        );

        if (
          typeof recordId !== "string" ||
          !recordId ||
          seenPaymentRecords.has(recordId)
        ) {
          return uncertain("PAYMENT_RECORD_CONFLICT");
        }

        seenPaymentRecords.add(recordId);

        const record =
          await stripe.paymentRecords.retrieve(recordId);

        if (
          record?.id !== recordId ||
          record.livemode !== true ||
          record.object !== "payment_record"
        ) {
          return uncertain("PAYMENT_RECORD_IDENTITY_MISMATCH");
        }

        paymentRecords.push(record);
      }

      const result = evaluateStripeInvoicePaidPeriod({
        subscription,
        invoice,
        lines,
        payments,
        paymentRecords,
        creditNotes,
        complete: true,
        now,
      });

      invoiceResults.push({
        ...result,
        invoiceId: invoice.id,
      });
    }

    const result = evaluateStripePaidPeriods({
      subscription,
      invoiceResults,
      complete: true,
      now,
    });

    return {
      ...result,
      readOnly: true,
      stripeSubscriptionId: subscriptionId,
      customerId: classification.customerId,
      package: classification.package,
      stripeCustomerId: objectId(subscription.customer),
      contractId: classification.contractId,
      paymentRecordIds: [...seenPaymentRecords],
      invoiceCount: invoices.length,
      verifiedPaidInvoices: invoiceResults.filter(
        result => result.complete && result.paid === true
      ).length,
      verifiedUnpaidInvoices: invoiceResults.filter(
        result => result.complete && result.paid === false
      ).length,
      unresolvedInvoices: invoiceResults.filter(
        result => result.complete !== true
      ).length,
      unresolvedReasons: [
        ...new Set(
          invoiceResults
            .filter(result => result.complete !== true)
            .map(result => result.reason)
        ),
      ],
    };

  } catch {
    return uncertain("STRIPE_PAID_PERIOD_READ_FAILED");
  }
}
