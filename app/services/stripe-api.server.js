import Stripe from "stripe";

export const STRIPE_API_VERSION = "2026-07-29.dahlia";

let stripeClient = null;

export function getStripeClient() {
  if (stripeClient) {
    return stripeClient;
  }

  const apiKey =
    String(process.env.STRIPE_SECRET_KEY || "").trim();

  if (!apiKey.startsWith("rk_live_")) {
    throw new Error(
      "Eingeschraenkter Stripe-Live-Schluessel fehlt."
    );
  }

  stripeClient = new Stripe(apiKey, {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 2,
    timeout: 15000,
  });

  return stripeClient;
}

export function verifyStripeWebhook(rawBody, signature) {
  const secret =
    String(process.env.STRIPE_WEBHOOK_SECRET || "").trim();

  if (!secret.startsWith("whsec_")) {
    throw new Error(
      "Stripe-Webhook-Geheimnis fehlt."
    );
  }

  if (
    typeof signature !== "string" ||
    !signature.trim()
  ) {
    throw new Error("Stripe-Signatur fehlt.");
  }

  const event =
    getStripeClient().webhooks.constructEvent(
      rawBody,
      signature,
      secret,
      300
    );

  if (event.livemode !== true) {
    throw new Error(
      "Stripe-Testereignisse sind nicht erlaubt."
    );
  }

  return event;
}

export async function retrieveStripeSubscription(
  subscriptionId
) {
  if (
    typeof subscriptionId !== "string" ||
    !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)
  ) {
    throw new Error(
      "Ungueltige Stripe-Abonnement-ID."
    );
  }

  const subscription =
    await getStripeClient().subscriptions.retrieve(
      subscriptionId
    );

  if (
    subscription.id !== subscriptionId ||
    subscription.livemode !== true
  ) {
    throw new Error(
      "Stripe-Abonnement konnte nicht verifiziert werden."
    );
  }

  return subscription;
}

export async function listStripeCustomerSubscriptions(
  customerId
) {
  if (
    typeof customerId !== "string" ||
    !/^cus_[A-Za-z0-9]+$/.test(customerId)
  ) {
    throw new Error(
      "Ungueltige Stripe-Kunden-ID."
    );
  }

  const subscriptions = [];

  for await (
    const subscription of
    getStripeClient().subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
    })
  ) {
    const ownerId =
      typeof subscription.customer === "string"
        ? subscription.customer
        : subscription.customer?.id;

    if (
      ownerId !== customerId ||
      subscription.livemode !== true
    ) {
      throw new Error(
        "Stripe-Kundenzuordnung konnte nicht verifiziert werden."
      );
    }

    subscriptions.push(subscription);

    if (subscriptions.length > 10000) {
      throw new Error(
        "Stripe-Abonnementlimit ueberschritten."
      );
    }
  }

  return subscriptions;
}


export async function listAllStripeSubscriptions() {
  const subscriptions = [];
  const seenIds = new Set();

  for await (
    const subscription of
    getStripeClient().subscriptions.list({
      status: "all",
      limit: 100,
    })
  ) {
    if (
      subscription.livemode !== true ||
      typeof subscription.id !== "string" ||
      !/^sub_[A-Za-z0-9]+$/.test(subscription.id)
    ) {
      throw new Error(
        "Stripe-Abonnement konnte nicht verifiziert werden."
      );
    }

    if (seenIds.has(subscription.id)) {
      throw new Error(
        "Doppelte Stripe-Abonnement-ID."
      );
    }

    seenIds.add(subscription.id);
    subscriptions.push(subscription);

    if (subscriptions.length > 10000) {
      throw new Error(
        "Stripe-Abonnementlimit ueberschritten."
      );
    }
  }

  return subscriptions;
}

export async function retrieveStripeProduct(productId) {
  if (
    typeof productId !== "string" ||
    !/^prod_[A-Za-z0-9]+$/.test(productId)
  ) {
    throw new Error(
      "Ungueltige Stripe-Produkt-ID."
    );
  }

  const product =
    await getStripeClient().products.retrieve(
      productId
    );

  if (
    product.id !== productId ||
    product.livemode !== true ||
    product.deleted === true
  ) {
    throw new Error(
      "Stripe-Produkt konnte nicht verifiziert werden."
    );
  }

  return product;
}
