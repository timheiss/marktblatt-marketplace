import {
  listAllStripeSubscriptions,
  retrieveStripeProduct,
} from "./stripe-api.server.js";

import {
  identifyMarktblattPackageFromMetadata,
} from "./marktblatt-packages.server.js";

import {
  evaluateStripeSubscriptionStatus,
  decideBusinessCustomerTag,
} from "./stripe-subscription-status.server.js";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

export async function classifyStripeSubscription(
  subscription,
  loadProduct = retrieveStripeProduct,
  now = Date.now()
) {
  const metadata = subscription?.metadata ?? {};

  const shop = metadata.shopify_shop_domain;
  const customerId = metadata.shopify_customer_id;

  if (shop && shop !== ALLOWED_SHOP) {
    return { type: "ignored" };
  }

  if (
    subscription?.livemode !== true ||
    shop !== ALLOWED_SHOP ||
    typeof customerId !== "string" ||
    !/^gid:\/\/shopify\/Customer\/\d+$/.test(customerId)
  ) {
    return {
      type: "uncertain",
      customerId: null,
    };
  }

  const uncertain = () => ({
    type: "uncertain",
    customerId,
  });

  if (
    !/^gid:\/\/shopify\/SubscriptionContract\/\d+$/.test(
      metadata.shopify_subscription_contract_id ?? ""
    )
  ) {
    return uncertain();
  }

  const items = subscription.items;

  if (
    items?.has_more !== false ||
    !Array.isArray(items.data) ||
    items.data.length !== 1
  ) {
    return uncertain();
  }

  const item = items.data[0];

  const stripeProductId =
    typeof item.price?.product === "string"
      ? item.price.product
      : item.price?.product?.id;

  if (!stripeProductId) {
    return uncertain();
  }

  const product = await loadProduct(stripeProductId);

  const packageInfo =
    identifyMarktblattPackageFromMetadata(
      product.metadata
    );

  if (!packageInfo) {
    return uncertain();
  }

  const status =
    evaluateStripeSubscriptionStatus(
      subscription,
      now
    );

  const toDate = (value) =>
    Number.isSafeInteger(value) &&
    value > 0 &&
    Number.isFinite(new Date(value * 1000).getTime())
      ? new Date(value * 1000).toISOString()
      : null;

  return {
    type: "marktblatt",
    customerId,
    stripeSubscriptionId: subscription.id,
    stripeCustomerId:
      typeof subscription.customer === "string"
        ? subscription.customer
        : subscription.customer?.id ?? null,
    contractId:
      metadata.shopify_subscription_contract_id,
    package: packageInfo.name,
    productLimit: packageInfo.limit,
    rank: packageInfo.rank,
    status,
    stripeStatus: subscription.status,
    cancelAtPeriodEnd:
      subscription.cancel_at_period_end === true,
    currentPeriodStart:
      toDate(item.current_period_start),
    currentPeriodEnd:
      toDate(item.current_period_end),
    billingInterval:
      item.price?.recurring?.interval ?? null,
  };
}

export async function buildStripeSubscriptionOverview({
  loadSubscriptions = listAllStripeSubscriptions,
  loadProduct = retrieveStripeProduct,
  now = Date.now(),
} = {}) {
  const subscriptions = await loadSubscriptions();

  if (!Array.isArray(subscriptions)) {
    throw new Error(
      "Stripe-Abonnementliste ist ungueltig."
    );
  }

  const productCache = new Map();
  const customers = new Map();

  let unresolvedSubscriptions = 0;
  let ignoredSubscriptions = 0;

  const cachedProduct = async (id) => {
    if (!productCache.has(id)) {
      productCache.set(id, await loadProduct(id));
    }

    return productCache.get(id);
  };

  for (const subscription of subscriptions) {
    const result =
      await classifyStripeSubscription(
        subscription,
        cachedProduct,
        now
      );

    if (result.type === "ignored") {
      ignoredSubscriptions++;
      continue;
    }

    if (!result.customerId) {
      unresolvedSubscriptions++;
      continue;
    }

    if (!customers.has(result.customerId)) {
      customers.set(result.customerId, []);
    }

    customers.get(result.customerId).push(result);
  }

  const results = [];

  for (const [customerId, records] of customers) {
    const statuses = records.map(
      (record) =>
        record.type === "marktblatt"
          ? record.status
          : "uncertain"
    );

    const validPackages = records
      .filter(
        (record) =>
          record.type === "marktblatt" &&
          record.status === "valid"
      )
      .sort((a, b) => b.rank - a.rank);

    const complete =
      unresolvedSubscriptions === 0 &&
      records.every(
        (record) => record.type === "marktblatt"
      );

    results.push({
      customerId,
      complete,
      tagDecision:
        decideBusinessCustomerTag(
          statuses,
          { complete }
        ),
      activePackage:
        validPackages[0] ?? null,
      subscriptions: records,
    });
  }

  return {
    complete: unresolvedSubscriptions === 0,
    totalSubscriptions: subscriptions.length,
    ignoredSubscriptions,
    unresolvedSubscriptions,
    customers: results,
  };
}
