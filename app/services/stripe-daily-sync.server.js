import {
  planStripeCustomerReconciliation,
} from "./stripe-customer-reconciliation.server.js";

import {
  resolveStripeWebhookCustomer,
  resolveStripeCustomerTagDecision,
} from "./stripe-webhook-customer.server.js";

import {
  applyBusinessCustomerTag,
} from "./customer-tags.server.js";

const SHOP = "0yr6cb-b4.myshopify.com";

export async function runStripeDailySync({
  db,
  loadAdmin,
  dryRun = true,
  env = process.env,
  plan = planStripeCustomerReconciliation,
  resolveCustomer = resolveStripeWebhookCustomer,
  resolveDecision = resolveStripeCustomerTagDecision,
  applyTag = applyBusinessCustomerTag,
} = {}) {
  const writeEnabled = () =>
    env.STRIPE_DAILY_SYNC_ENABLED === "true" &&
    env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED === "true" &&
    env.STRIPE_WEBHOOK_ENABLED !== "true";

  const removalEnabled = () =>
    writeEnabled() &&
    env.STRIPE_CUSTOMER_TAG_REMOVAL_ENABLED === "true";

  const summary = {
    success: false,
    dryRun: dryRun !== false,
    customerCount: 0,
    added: 0,
    removed: 0,
    unchanged: 0,
    wouldAdd: 0,
    wouldRemove: 0,
    skipped: 0,
    failed: 0,
    startedAt: new Date().toISOString(),
    completedAt: null,
  };

  if (dryRun === false && !writeEnabled()) {
    return {
      ...summary,
      reason: "DAILY_SYNC_DISABLED",
    };
  }

  if (
    !db ||
    typeof db.$transaction !== "function" ||
    typeof loadAdmin !== "function"
  ) {
    throw new Error("INVALID_SYNC_CONFIGURATION");
  }

  try {
    return await db.$transaction(
      async tx => {
        const locks = await tx.$queryRaw`
          SELECT pg_try_advisory_xact_lock(
            704202624::bigint
          ) AS acquired
        `;

        if (
          !Array.isArray(locks) ||
          locks.length !== 1 ||
          locks[0]?.acquired !== true
        ) {
          return {
            ...summary,
            reason: "SYNC_BUSY",
          };
        }

        const overview = await plan();

        if (
          overview?.success !== true ||
          overview.complete !== true ||
          overview.readOnly !== true ||
          overview.writeCount !== 0 ||
          !Array.isArray(overview.customers)
        ) {
          return {
            ...summary,
            reason: "SYNC_INCOMPLETE",
          };
        }

        summary.customerCount =
          overview.customers.length;

        if (summary.customerCount === 0) {
          return {
            ...summary,
            success: true,
            completedAt: new Date().toISOString(),
          };
        }

        const admin = await loadAdmin(SHOP);

        const seen = new Set();

        for (const customer of overview.customers) {
          if (
            customer.complete !== true ||
            typeof customer.customerId !== "string" ||
            !/^gid:\/\/shopify\/Customer\/\d+$/.test(
              customer.customerId
            ) ||
            seen.has(customer.customerId) ||
            !["add", "remove", "unchanged"].includes(
              customer.tagDecision
            )
          ) {
            summary.failed++;
            continue;
          }

          seen.add(customer.customerId);

          if (customer.tagDecision === "unchanged") {
            summary.unchanged++;
            continue;
          }

          if (dryRun === false && !writeEnabled()) {
            summary.skipped++;
            break;
          }

          if (
            dryRun === false &&
            customer.tagDecision === "remove" &&
            !removalEnabled()
          ) {
            summary.skipped++;
            continue;
          }

          try {
            const remainingLock =
              await tx.stripeCustomerSyncLock.findUnique({
                where: {
                  customerId: customer.customerId,
                },
                select: {
                  customerId: true,
                },
              });

            if (remainingLock !== null) {
              summary.skipped++;
              continue;
            }

            const identity = await resolveCustomer(
              customer.stripeSubscriptionId
            );

            if (
              identity?.type !== "marktblatt" ||
              identity.shop !== SHOP ||
              identity.customerId !== customer.customerId ||
              identity.stripeSubscriptionId !==
                customer.stripeSubscriptionId
            ) {
              summary.skipped++;
              continue;
            }

            const fresh = await resolveDecision(identity);

            if (
              fresh?.complete !== true ||
              fresh.shop !== SHOP ||
              fresh.customerId !== customer.customerId ||
              fresh.tagDecision !== customer.tagDecision ||
              fresh.subscriptionCount !==
                customer.subscriptionCount ||
              !Number.isSafeInteger(
                fresh.validSubscriptionCount
              ) ||
              (
                fresh.tagDecision === "add" &&
                fresh.validSubscriptionCount < 1
              ) ||
              (
                fresh.tagDecision === "remove" &&
                fresh.validSubscriptionCount !== 0
              )
            ) {
              summary.skipped++;
              continue;
            }

            if (
              dryRun === false &&
              (
                !writeEnabled() ||
                (
                  fresh.tagDecision === "remove" &&
                  !removalEnabled()
                )
              )
            ) {
              summary.skipped++;
              continue;
            }

            /*
             * Confirm the transaction is still active
             * immediately before the external operation.
             */
            await tx.$queryRaw`SELECT 1`;

            const result = await applyTag({
              admin,
              shop: SHOP,
              customerId: customer.customerId,
              decision: fresh.tagDecision,
              complete: true,
              dryRun: dryRun !== false,
            });

            if (
              result?.success !== true ||
              result.decision !== fresh.tagDecision ||
              typeof result.changed !== "boolean" ||
              typeof result.tagPresent !== "boolean"
            ) {
              summary.failed++;
              break;
            }

            if (dryRun !== false) {
              if (result.changed !== false) {
                summary.failed++;
                break;
              }

              if (result.wouldChange === true) {
                if (fresh.tagDecision === "add") {
                  summary.wouldAdd++;
                } else {
                  summary.wouldRemove++;
                }
              } else {
                summary.unchanged++;
              }

              continue;
            }

            if (
              result.tagPresent !==
                (fresh.tagDecision === "add")
            ) {
              summary.failed++;
              break;
            }

            if (!result.changed) {
              summary.unchanged++;
            } else if (fresh.tagDecision === "add") {
              summary.added++;
            } else {
              summary.removed++;
            }

          } catch {
            summary.failed++;

            // Stop after an uncertain operation.
            break;
          }
        }

        return {
          ...summary,
          success:
            summary.failed === 0 &&
            summary.skipped === 0,
          completedAt: new Date().toISOString(),
        };
      },
      {
        maxWait: 5000,
        timeout: 300000,
      }
    );

  } catch {
    return {
      ...summary,
      success: false,
      reason: "SYNC_UNCONFIRMED",
      completedAt: new Date().toISOString(),
    };
  }
}
