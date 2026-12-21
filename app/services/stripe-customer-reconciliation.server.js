import {
  buildStripeSubscriptionOverview,
} from "./stripe-subscription.server.js";

import {
  resolveStripeWebhookCustomer,
  resolveStripeCustomerTagDecision,
} from "./stripe-webhook-customer.server.js";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

export async function planStripeCustomerReconciliation({
  loadOverview = buildStripeSubscriptionOverview,
  resolveCustomer = resolveStripeWebhookCustomer,
  resolveDecision = resolveStripeCustomerTagDecision,
} = {}) {
  const blocked = reason => ({
    success: false,
    complete: false,
    readOnly: true,
    reason,
    customers: [],
    customerCount: 0,
    addCount: 0,
    removeCount: 0,
    unchangedCount: 0,
    writeCount: 0,
  });

  let overview;

  try {
    overview = await loadOverview();
  } catch {
    return blocked("STRIPE_OVERVIEW_FAILED");
  }

  if (
    overview?.complete !== true ||
    overview.unresolvedSubscriptions !== 0 ||
    !Array.isArray(overview.customers)
  ) {
    return blocked("STRIPE_OVERVIEW_INCOMPLETE");
  }

  const seenCustomers = new Set();
  const seenSubscriptions = new Set();
  const seenContracts = new Set();

  const candidates = [];

  /*
   * Validate the entire overview before resolving
   * individual customer decisions.
   */
  for (const customer of overview.customers) {
    if (
      customer?.complete !== true ||
      typeof customer.customerId !== "string" ||
      !/^gid:\/\/shopify\/Customer\/\d+$/.test(
        customer.customerId
      ) ||
      seenCustomers.has(customer.customerId) ||
      !Array.isArray(customer.subscriptions) ||
      customer.subscriptions.length === 0
    ) {
      return blocked("CUSTOMER_OVERVIEW_INVALID");
    }

    seenCustomers.add(customer.customerId);

    for (const subscription of customer.subscriptions) {
      if (
        subscription?.type !== "marktblatt" ||
        subscription.customerId !== customer.customerId ||
        typeof subscription.stripeSubscriptionId !== "string" ||
        !/^sub_[A-Za-z0-9]+$/.test(
          subscription.stripeSubscriptionId
        ) ||
        seenSubscriptions.has(
          subscription.stripeSubscriptionId
        ) ||
        typeof subscription.stripeCustomerId !== "string" ||
        !/^cus_[A-Za-z0-9]+$/.test(
          subscription.stripeCustomerId
        ) ||
        typeof subscription.contractId !== "string" ||
        !/^gid:\/\/shopify\/SubscriptionContract\/\d+$/.test(
          subscription.contractId
        ) ||
        seenContracts.has(subscription.contractId) ||
        !["valid", "ended", "uncertain"].includes(
          subscription.status
        ) ||
        ![
          "Starter",
          "Business",
          "Professional",
          "Enterprise",
        ].includes(subscription.package)
      ) {
        return blocked("SUBSCRIPTION_OVERVIEW_INVALID");
      }

      seenSubscriptions.add(
        subscription.stripeSubscriptionId
      );

      seenContracts.add(subscription.contractId);
    }

    /*
     * Prefer a valid subscription as the reference.
     * The final decision always considers all contracts.
     */
    const reference =
      customer.subscriptions.find(
        subscription => subscription.status === "valid"
      ) ?? customer.subscriptions[0];

    candidates.push({
      customerId: customer.customerId,
      stripeSubscriptionId:
        reference.stripeSubscriptionId,
      stripeCustomerId:
        reference.stripeCustomerId,
      subscriptionCount:
        customer.subscriptions.length,
    });
  }

  const results = [];

  for (const candidate of candidates) {
    const unchanged = reason => ({
      customerId: candidate.customerId,
      stripeSubscriptionId:
        candidate.stripeSubscriptionId,
      complete: false,
      tagDecision: "unchanged",
      reason,
    });

    try {
      const identity = await resolveCustomer(
        candidate.stripeSubscriptionId
      );

      if (
        identity?.type !== "marktblatt" ||
        identity.shop !== ALLOWED_SHOP ||
        identity.customerId !== candidate.customerId ||
        identity.stripeSubscriptionId !==
          candidate.stripeSubscriptionId ||
        identity.stripeCustomerId !==
          candidate.stripeCustomerId
      ) {
        results.push(
          unchanged("CUSTOMER_IDENTITY_CHANGED")
        );

        continue;
      }

      const decision = await resolveDecision(identity);

      if (
        decision?.complete !== true ||
        decision.shop !== ALLOWED_SHOP ||
        decision.customerId !== candidate.customerId ||
        !["add", "remove", "unchanged"].includes(
          decision.tagDecision
        ) ||
        !Number.isSafeInteger(
          decision.subscriptionCount
        ) ||
        decision.subscriptionCount !==
          candidate.subscriptionCount ||
        !Number.isSafeInteger(
          decision.validSubscriptionCount
        ) ||
        decision.validSubscriptionCount < 0 ||
        decision.validSubscriptionCount >
          decision.subscriptionCount
      ) {
        results.push(
          unchanged("CUSTOMER_DECISION_UNRESOLVED")
        );

        continue;
      }

      if (
        (
          decision.tagDecision === "add" &&
          decision.validSubscriptionCount < 1
        ) ||
        (
          decision.tagDecision === "remove" &&
          decision.validSubscriptionCount !== 0
        )
      ) {
        results.push(
          unchanged("CUSTOMER_DECISION_CONFLICT")
        );

        continue;
      }

      results.push({
        customerId: candidate.customerId,
        stripeSubscriptionId:
          candidate.stripeSubscriptionId,
        complete: true,
        tagDecision: decision.tagDecision,
        subscriptionCount:
          decision.subscriptionCount,
        validSubscriptionCount:
          decision.validSubscriptionCount,
        reason: null,
      });

    } catch {
      results.push(
        unchanged("CUSTOMER_RECONCILIATION_FAILED")
      );
    }
  }

  const complete = results.every(
    result => result.complete === true
  );

  const count = decision =>
    results.filter(
      result => result.tagDecision === decision
    ).length;

  return {
    success: complete,
    complete,
    readOnly: true,
    customerCount: results.length,
    subscriptionCount: seenSubscriptions.size,
    addCount: count("add"),
    removeCount: count("remove"),
    unchangedCount: count("unchanged"),
    unresolvedCount: results.filter(
      result => result.complete !== true
    ).length,
    writeCount: 0,
    customers: results,
  };
}
