const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

function objectId(value) {
  return typeof value === "string"
    ? value
    : value?.id ?? null;
}

function validAmount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validTimestamp(value) {
  return (
    Number.isSafeInteger(value) &&
    value > 0 &&
    Number.isFinite(new Date(value * 1000).getTime())
  );
}

function moneyMatches(value, amount, currency) {
  return (
    value?.currency === currency &&
    validAmount(value?.value) &&
    value.value === amount
  );
}

function emptyCredits(value) {
  return (
    value === null ||
    (Array.isArray(value) && value.length === 0)
  );
}

function uncertain(reason) {
  return {
    complete: false,
    paidUntil: null,
    reason,
  };
}

export function evaluateStripeInvoicePaidPeriod({
  subscription,
  invoice,
  lines,
  payments,
  paymentRecords,
  creditNotes,
  complete = false,
  now = Date.now(),
} = {}) {
  if (
    complete !== true ||
    !Number.isFinite(now)
  ) {
    return uncertain("DATA_INCOMPLETE");
  }

  if (
    subscription?.livemode !== true ||
    subscription.metadata?.shopify_shop_domain !== ALLOWED_SHOP ||
    !/^gid:\/\/shopify\/Customer\/\d+$/.test(
      subscription.metadata?.shopify_customer_id ?? ""
    ) ||
    !/^sub_[A-Za-z0-9]+$/.test(subscription.id ?? "") ||
    !/^cus_[A-Za-z0-9]+$/.test(
      objectId(subscription.customer) ?? ""
    )
  ) {
    return uncertain("SUBSCRIPTION_UNRESOLVED");
  }

  const subscriptionId = subscription.id;
  const customerId = objectId(subscription.customer);

  if (
    invoice?.livemode !== true ||
    !/^in_[A-Za-z0-9]+$/.test(invoice.id ?? "") ||
    objectId(invoice.customer) !== customerId ||
    invoice.parent?.type !== "subscription_details" ||
    objectId(
      invoice.parent?.subscription_details?.subscription
    ) !== subscriptionId ||
    (
      invoice.subscription != null &&
      objectId(invoice.subscription) !== subscriptionId
    )
  ) {
    return uncertain("INVOICE_UNRESOLVED");
  }

  const currency = invoice.currency;

  if (
    typeof currency !== "string" ||
    !/^[a-z]{3}$/.test(currency) ||
    !validAmount(invoice.total) ||
    invoice.total === 0 ||
    !validAmount(invoice.amount_paid) ||
    !validAmount(invoice.amount_due) ||
    !validAmount(invoice.amount_remaining) ||
    invoice.amount_due !== invoice.total ||
    invoice.starting_balance !== 0 ||
    invoice.ending_balance !== 0 ||
    invoice.pre_payment_credit_notes_amount !== 0 ||
    invoice.post_payment_credit_notes_amount !== 0 ||
    !Array.isArray(creditNotes) ||
    creditNotes.length !== 0
  ) {
    return uncertain("INVOICE_AMOUNTS_UNRESOLVED");
  }

  if (
    subscription.items?.has_more !== false ||
    !Array.isArray(subscription.items.data) ||
    subscription.items.data.length !== 1 ||
    !Array.isArray(lines) ||
    lines.length !== 1
  ) {
    return uncertain("INVOICE_LINES_UNRESOLVED");
  }

  const line = lines[0];
  const item = subscription.items.data[0];
  const details = line?.parent?.subscription_item_details;

  if (
    line?.livemode !== true ||
    objectId(line.invoice) !== invoice.id ||
    line.parent?.type !== "subscription_item_details" ||
    objectId(details?.subscription) !== subscriptionId ||
    objectId(details?.subscription_item) !== item.id ||
    (
      line.subscription != null &&
      objectId(line.subscription) !== subscriptionId
    ) ||
    details?.proration !== false ||
    details?.proration_details?.credited_items != null ||
    line.currency !== currency ||
    line.quantity !== 1 ||
    (
      line.quantity_decimal != null &&
      !/^1(?:\.0+)?$/.test(line.quantity_decimal)
    ) ||
    line.amount !== invoice.total ||
    !emptyCredits(line.discount_amounts) ||
    !emptyCredits(line.pretax_credit_amounts)
  ) {
    return uncertain("INVOICE_LINE_UNRESOLVED");
  }

  const start = line.period?.start;
  const end = line.period?.end;

  if (
    !validTimestamp(start) ||
    !validTimestamp(end) ||
    start >= end
  ) {
    return uncertain("PERIOD_UNRESOLVED");
  }

  if (
    !Array.isArray(payments) ||
    payments.length === 0 ||
    !Array.isArray(paymentRecords)
  ) {
    return uncertain("PAYMENTS_UNRESOLVED");
  }

  const seenPayments = new Set();

  for (const payment of payments) {
    if (
      payment?.livemode !== true ||
      typeof payment.id !== "string" ||
      !payment.id ||
      seenPayments.has(payment.id) ||
      objectId(payment.invoice) !== invoice.id ||
      payment.currency !== currency ||
      !["paid", "open", "canceled"].includes(payment.status) ||
      !validAmount(payment.amount_requested) ||
      (
        payment.status !== "paid" &&
        payment.amount_paid !== null &&
        payment.amount_paid !== 0
      )
    ) {
      return uncertain("PAYMENT_UNRESOLVED");
    }

    seenPayments.add(payment.id);
  }

  const paidPayments = payments.filter(
    payment => payment.status === "paid"
  );

  if (
    invoice.status === "open" &&
    invoice.amount_paid === 0 &&
    invoice.amount_remaining === invoice.total &&
    paidPayments.length === 0
  ) {
    // An open invoice does not establish a paid period.
    // Unknown or contradictory external records remain blocked.
    const openRecords = payments.filter(
      payment =>
        payment.status === "open" &&
        payment.payment?.type === "payment_record"
    );

    if (
      openRecords.length !== 1 ||
      paymentRecords.length !== 1
    ) {
      return uncertain("OPEN_PAYMENT_UNRESOLVED");
    }

    const record = paymentRecords[0];

    if (
      record?.object !== "payment_record" ||
      record.livemode !== true ||
      record.id !== objectId(
        openRecords[0].payment.payment_record
      ) ||
      (
        record.customer_details?.customer != null &&
        record.customer_details.customer !== customerId
      ) ||
      !moneyMatches(
        record.amount_requested,
        invoice.total,
        currency
      ) ||
      !moneyMatches(record.amount_authorized, 0, currency) ||
      !moneyMatches(record.amount_guaranteed, 0, currency) ||
      !moneyMatches(record.amount_refunded, 0, currency)
    ) {
      return uncertain("OPEN_PAYMENT_UNRESOLVED");
    }

    return {
      complete: true,
      paidUntil: null,
      paid: false,
      reason: "INVOICE_UNPAID",
    };
  }

  if (
    invoice.status !== "paid" ||
    invoice.amount_paid !== invoice.total ||
    invoice.amount_remaining !== 0 ||
    !validTimestamp(invoice.status_transitions?.paid_at) ||
    invoice.status_transitions.paid_at * 1000 > now ||
    paidPayments.length !== 1 ||
    payments.some(payment => payment.status === "open")
  ) {
    return uncertain("PAYMENT_NOT_FULLY_VERIFIED");
  }

  const payment = paidPayments[0];

  if (
    payment.amount_paid !== invoice.total ||
    payment.amount_requested !== invoice.total ||
    payment.payment?.type !== "payment_record" ||
    !objectId(payment.payment.payment_record) ||
    paymentRecords.length !== 1
  ) {
    return uncertain("PAYMENT_TYPE_UNSUPPORTED");
  }

  const record = paymentRecords[0];

  if (
    record?.object !== "payment_record" ||
    record.livemode !== true ||
    record.id !== objectId(payment.payment.payment_record) ||
    (
      record.customer_details?.customer != null &&
      record.customer_details.customer !== customerId
    ) ||
    record.payment_method_details?.type !== "custom"
  ) {
    return uncertain("PAYMENT_RECORD_UNRESOLVED");
  }

  for (const field of [
    "amount_requested",
    "amount_authorized",
    "amount_guaranteed",
  ]) {
    if (!moneyMatches(record[field], invoice.total, currency)) {
      return uncertain("PAYMENT_RECORD_AMOUNT_MISMATCH");
    }
  }

  for (const field of [
    "amount_refunded",
    "amount_canceled",
    "amount_failed",
  ]) {
    if (!moneyMatches(record[field], 0, currency)) {
      return uncertain("PAYMENT_RECORD_ADJUSTED");
    }
  }

  return {
    complete: true,
    paid: true,
    paidUntil: new Date(end * 1000).toISOString(),
    periodStart: new Date(start * 1000).toISOString(),
    reason: "PAID_PERIOD_VERIFIED",
  };
}

export function evaluateStripePaidPeriods({
  subscription,
  invoiceResults,
  complete = false,
  now = Date.now(),
} = {}) {
  if (
    complete !== true ||
    !Number.isFinite(now) ||
    subscription?.livemode !== true ||
    subscription.metadata?.shopify_shop_domain !== ALLOWED_SHOP ||
    !Array.isArray(invoiceResults) ||
    invoiceResults.length === 0 ||
    invoiceResults.some(result => result?.complete !== true)
  ) {
    return uncertain("PAID_PERIODS_INCOMPLETE");
  }

  const paidResults = invoiceResults.filter(
    result => result.paid === true
  );

  if (paidResults.length === 0) {
    return uncertain("NO_VERIFIED_PAID_PERIOD");
  }

  const ends = paidResults.map(
    result => Date.parse(result.paidUntil)
  );

  if (
    ends.some(end => !Number.isFinite(end)) ||
    invoiceResults.some(
      result =>
        result.paid !== true &&
        (
          result.paid !== false ||
          result.paidUntil !== null
        )
    )
  ) {
    return uncertain("PAID_PERIOD_INVALID");
  }

  const paidUntilMs = Math.max(...ends);

  const endedAt = subscription.ended_at;

  const terminationVerified =
    subscription.status === "canceled" &&
    validTimestamp(endedAt) &&
    endedAt * 1000 <= now;

  const earliestRemovalMs = terminationVerified
    ? Math.max(paidUntilMs, endedAt * 1000)
    : null;

  return {
    complete: true,
    paidUntil: new Date(paidUntilMs).toISOString(),
    paidPeriodExpired: now > paidUntilMs,
    terminationVerified,
    earliestRemovalAt:
      earliestRemovalMs === null
        ? null
        : new Date(earliestRemovalMs).toISOString(),
    removalCandidate:
      earliestRemovalMs !== null &&
      now > earliestRemovalMs,
    readOnly: true,
  };
}
