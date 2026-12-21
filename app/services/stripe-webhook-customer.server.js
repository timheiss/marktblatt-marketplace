import {
  retrieveStripeSubscription,
} from "./stripe-api.server.js";

import {
  classifyStripeSubscription,
  buildStripeSubscriptionOverview,
} from "./stripe-subscription.server.js";

import {
  loadStripePaidPeriod,
} from "./stripe-paid-period-loader.server.js";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

function validateCustomerId(customerId) {
  return (
    typeof customerId === "string" &&
    /^gid:\/\/shopify\/Customer\/\d+$/.test(customerId)
  );
}

function validateSubscriptionId(subscriptionId) {
  return (
    typeof subscriptionId === "string" &&
    /^sub_[A-Za-z0-9]+$/.test(subscriptionId)
  );
}

export async function resolveStripeWebhookCustomer(
  subscriptionId,
  {
    loadSubscription = retrieveStripeSubscription,
    classifySubscription = classifyStripeSubscription,
  } = {}
) {
  if (!validateSubscriptionId(subscriptionId)) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  const subscription =
    await loadSubscription(subscriptionId);

  if (
    subscription?.id !== subscriptionId ||
    subscription?.livemode !== true
  ) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  const metadata =
    subscription.metadata ?? {};

  const shop =
    metadata.shopify_shop_domain;

  const customerId =
    metadata.shopify_customer_id;

  if (
    typeof shop === "string" &&
    shop &&
    shop !== ALLOWED_SHOP
  ) {
    return {
      type: "ignored",
      reason: "FOREIGN_SHOP",
    };
  }

  if (
    shop !== ALLOWED_SHOP ||
    !validateCustomerId(customerId)
  ) {
    throw new Error("CUSTOMER_UNRESOLVED");
  }

  const classification =
    await classifySubscription(subscription);

  if (
    classification?.type !== "marktblatt" ||
    classification.customerId !== customerId ||
    classification.stripeSubscriptionId !== subscriptionId
  ) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  if (
    typeof classification.stripeCustomerId !== "string" ||
    !/^cus_[A-Za-z0-9]+$/.test(
      classification.stripeCustomerId
    )
  ) {
    throw new Error("CUSTOMER_UNRESOLVED");
  }

  return {
    type: "marktblatt",
    shop: ALLOWED_SHOP,
    customerId,
    stripeSubscriptionId: subscriptionId,
    stripeCustomerId:
      classification.stripeCustomerId,
  };
}

export async function resolveStripeCustomerTagDecision(
  {
    shop,
    customerId,
    stripeSubscriptionId,
  },
  {
    loadOverview = buildStripeSubscriptionOverview,
    loadPaidPeriod = loadStripePaidPeriod,
    now = Date.now(),
  } = {}
) {
  if (shop !== ALLOWED_SHOP) {
    throw new Error("INVALID_MARKTBLATT_SHOP");
  }

  if (!validateCustomerId(customerId)) {
    throw new Error("CUSTOMER_UNRESOLVED");
  }

  if (!validateSubscriptionId(stripeSubscriptionId)) {
    throw new Error("SUBSCRIPTION_UNRESOLVED");
  }

  const unchanged = (reason) => ({
    shop,
    customerId,
    complete: false,
    tagDecision: "unchanged",
    reason,
  });

  const overview =
    await loadOverview();

  if (
    overview?.complete !== true ||
    overview.unresolvedSubscriptions !== 0 ||
    !Array.isArray(overview.customers)
  ) {
    return unchanged("SYNC_INCOMPLETE");
  }

  const matches = overview.customers.filter(
    (customer) =>
      customer.customerId === customerId
  );

  if (matches.length !== 1) {
    return unchanged("CUSTOMER_UNRESOLVED");
  }

  const customer = matches[0];

  if (
    customer.complete !== true ||
    !Array.isArray(customer.subscriptions) ||
    customer.subscriptions.length === 0
  ) {
    return unchanged("SYNC_INCOMPLETE");
  }

  const subscriptions =
    customer.subscriptions;

  const seenIds = new Set();

  for (const subscription of subscriptions) {
    if (
      subscription.type !== "marktblatt" ||
      subscription.customerId !== customerId ||
      !validateSubscriptionId(
        subscription.stripeSubscriptionId
      ) ||
      seenIds.has(
        subscription.stripeSubscriptionId
      ) ||
      !["valid", "ended", "uncertain"].includes(
        subscription.status
      )
    ) {
      return unchanged("SYNC_INCOMPLETE");
    }

    seenIds.add(
      subscription.stripeSubscriptionId
    );
  }

  if (!seenIds.has(stripeSubscriptionId)) {
    return unchanged("SUBSCRIPTION_UNRESOLVED");
  }

  const validSubscriptions =
    subscriptions.filter(
      (subscription) =>
        subscription.status === "valid"
    );

  let decision = "unchanged";

  if (
    customer.tagDecision === "add" &&
    validSubscriptions.length > 0
  ) {
    decision = "add";
  }

  if (
    customer.tagDecision === "remove" &&
    subscriptions.every(
      subscription =>
        subscription.status === "ended" &&
        subscription.stripeStatus === "canceled"
    )
  ) {
    if (!Number.isFinite(now)) {
      return unchanged("INVALID_CHECK_TIME");
    }

    const seenPaymentRecords = new Set();
    const seenContracts = new Set();

    for (const subscription of subscriptions) {
      if (
        !/^cus_[A-Za-z0-9]+$/.test(
          subscription.stripeCustomerId ?? ""
        ) ||
        !/^gid:\/\/shopify\/SubscriptionContract\/\d+$/.test(
          subscription.contractId ?? ""
        ) ||
        seenContracts.has(subscription.contractId)
      ) {
        return unchanged("CONTRACT_IDENTITY_UNRESOLVED");
      }

      seenContracts.add(subscription.contractId);

      let proof;

      try {
        proof = await loadPaidPeriod(
          subscription.stripeSubscriptionId,
          { now }
        );
      } catch {
        return unchanged("PAID_PERIOD_READ_FAILED");
      }

      if (
        proof?.complete !== true ||
        proof.readOnly !== true ||
        proof.stripeSubscriptionId !==
          subscription.stripeSubscriptionId ||
        proof.customerId !== customerId ||
        proof.stripeCustomerId !==
          subscription.stripeCustomerId ||
        proof.contractId !== subscription.contractId ||
        proof.package !== subscription.package ||
        proof.unresolvedInvoices !== 0 ||
        !Number.isSafeInteger(proof.invoiceCount) ||
        !Number.isSafeInteger(proof.verifiedPaidInvoices) ||
        !Number.isSafeInteger(proof.verifiedUnpaidInvoices) ||
        proof.verifiedPaidInvoices < 1 ||
        proof.verifiedUnpaidInvoices < 0 ||
        proof.invoiceCount !==
          proof.verifiedPaidInvoices +
          proof.verifiedUnpaidInvoices ||
        !Array.isArray(proof.paymentRecordIds) ||
        proof.paymentRecordIds.length !== proof.invoiceCount
      ) {
        return unchanged("PAID_PERIOD_UNRESOLVED");
      }

      for (const recordId of proof.paymentRecordIds) {
        if (
          typeof recordId !== "string" ||
          !recordId ||
          seenPaymentRecords.has(recordId)
        ) {
          return unchanged("PAYMENT_RECORD_CONFLICT");
        }

        seenPaymentRecords.add(recordId);
      }

      const paidUntil = Date.parse(proof.paidUntil);
      const earliestRemoval = Date.parse(
        proof.earliestRemovalAt
      );

      if (
        proof.terminationVerified !== true ||
        proof.paidPeriodExpired !== true ||
        proof.removalCandidate !== true ||
        !Number.isFinite(paidUntil) ||
        !Number.isFinite(earliestRemoval) ||
        earliestRemoval < paidUntil ||
        paidUntil >= now ||
        earliestRemoval >= now
      ) {
        return unchanged("PAID_PERIOD_NOT_EXPIRED");
      }
    }

    // Recheck the contract overview after payment reads.
    // This detects changes but is not an atomic Stripe snapshot.
    const fingerprint = records =>
      JSON.stringify(
        records.map(record => ({
          type: record.type,
          customerId: record.customerId,
          stripeSubscriptionId: record.stripeSubscriptionId,
          stripeCustomerId: record.stripeCustomerId,
          contractId: record.contractId,
          package: record.package,
          status: record.status,
          stripeStatus: record.stripeStatus,
          cancelAtPeriodEnd: record.cancelAtPeriodEnd,
          currentPeriodStart: record.currentPeriodStart,
          currentPeriodEnd: record.currentPeriodEnd,
          billingInterval: record.billingInterval,
        })).sort((a, b) =>
          a.stripeSubscriptionId.localeCompare(
            b.stripeSubscriptionId
          )
        )
      );

    let refreshed;

    try {
      refreshed = await loadOverview();
    } catch {
      return unchanged("OVERVIEW_RECHECK_FAILED");
    }

    if (
      refreshed?.complete !== true ||
      refreshed.unresolvedSubscriptions !== 0 ||
      !Array.isArray(refreshed.customers)
    ) {
      return unchanged("OVERVIEW_RECHECK_INCOMPLETE");
    }

    const refreshedMatches = refreshed.customers.filter(
      entry => entry.customerId === customerId
    );

    if (
      refreshedMatches.length !== 1 ||
      refreshedMatches[0].complete !== true ||
      refreshedMatches[0].tagDecision !== "remove" ||
      !Array.isArray(refreshedMatches[0].subscriptions)
    ) {
      return unchanged("CONTRACTS_CHANGED");
    }

    const refreshedSubscriptions =
      refreshedMatches[0].subscriptions;

    if (
      refreshedSubscriptions.some(
        entry =>
          !entry ||
          !validateSubscriptionId(
            entry.stripeSubscriptionId
          )
      ) ||
      fingerprint(refreshedSubscriptions) !==
        fingerprint(subscriptions)
    ) {
      return unchanged("CONTRACTS_CHANGED");
    }

    decision = "remove";
  }

  return {
    shop,
    customerId,
    complete: true,
    tagDecision: decision,
    subscriptionCount: subscriptions.length,
    validSubscriptionCount:
      validSubscriptions.length,
  };
}
