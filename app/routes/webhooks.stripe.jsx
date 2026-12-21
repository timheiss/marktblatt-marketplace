import { unauthenticated } from "../shopify.server";

import {
  processLockedStripeWebhookEvent,
} from "../services/stripe-webhook-processing.server.js";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

import db from "../db.server";

import {
  verifyStripeWebhook,
  STRIPE_API_VERSION,
} from "../services/stripe-api.server.js";

import {
  STRIPE_EVENT_TYPES,
  registerStripeWebhookEvent,
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  failStripeWebhookEvent,
} from "../services/stripe-webhook-events.server.js";

async function loadMarktblattAdmin(shop) {
  if (shop !== ALLOWED_SHOP) {
    throw new Error("INVALID_MARKTBLATT_SHOP");
  }

  const context =
    await unauthenticated.admin(ALLOWED_SHOP);

  if (
    !context?.admin ||
    typeof context.admin.graphql !== "function" ||
    context.session?.shop !== ALLOWED_SHOP
  ) {
    throw new Error("ADMIN_API_FAILED");
  }

  return context.admin;
}



import {
  createStripeWebhookAction,
  loader,
} from "../services/stripe-webhook-handler.server.js";

export { loader };

export const action = createStripeWebhookAction({
  db,
  verifyStripeWebhook,
  STRIPE_API_VERSION,
  STRIPE_EVENT_TYPES,
  registerStripeWebhookEvent,
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  failStripeWebhookEvent,
  processLockedStripeWebhookEvent,
  loadMarktblattAdmin,
});