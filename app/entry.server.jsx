import { PassThrough } from "stream";
import { renderToPipeableStream } from "react-dom/server";
import { ServerRouter } from "react-router";
import { createReadableStreamFromReadable } from "@react-router/node";
import { isbot } from "isbot";
import { addDocumentResponseHeaders } from "./shopify.server";

import db from "./db.server";
import { unauthenticated } from "./shopify.server";

import {
  startStripeDailyScheduler,
} from "./services/stripe-daily-scheduler.server.js";

import {
  createTrackingCleanupScheduler,
} from "./services/tracking-cleanup-scheduler.server.js";

const DAILY_SYNC_SHOP = "0yr6cb-b4.myshopify.com";

const schedulerKey = Symbol.for(
  "marktblatt.stripe.daily.scheduler"
);

if (
  process.env.NODE_ENV === "production" &&
  process.env.STRIPE_DAILY_SYNC_ENABLED === "true" &&
  process.env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED === "true" &&
  process.env.STRIPE_WEBHOOK_ENABLED !== "true" &&
  process.env.STRIPE_BACKGROUND_JOBS_ENABLED !== "true" &&
  !globalThis[schedulerKey]
) {
  try {
    const scheduler = startStripeDailyScheduler({
      db,

      async loadAdmin(shop) {
        if (shop !== DAILY_SYNC_SHOP) {
          throw new Error("INVALID_MARKTBLATT_SHOP");
        }

        const context =
          await unauthenticated.admin(DAILY_SYNC_SHOP);

        if (
          typeof context?.admin?.graphql !== "function" ||
          context.session?.shop !== DAILY_SYNC_SHOP
        ) {
          throw new Error("ADMIN_API_FAILED");
        }

        return context.admin;
      },
    });

    if (scheduler.started === true) {
      globalThis[schedulerKey] = scheduler;
    }

  } catch {
    console.error(
      "STRIPE_DAILY_SYNC: START_FAILED"
    );
  }
}

const trackingCleanupSchedulerKey = Symbol.for(
  "marktblatt.tracking.cleanup.scheduler"
);

if (
  process.env.NODE_ENV === "production" &&
  process.env.MARKTBLATT_TRACKING_CLEANUP_ENABLED === "true" &&
  process.env.MARKTBLATT_SHOP === DAILY_SYNC_SHOP &&
  !globalThis[trackingCleanupSchedulerKey]
) {
  try {
    const scheduler = createTrackingCleanupScheduler({ db });

    if (scheduler.start() === true) {
      globalThis[trackingCleanupSchedulerKey] = scheduler;

      console.info(
        "MARKTBLATT_TRACKING_CLEANUP: STARTED"
      );
    }
  } catch {
    console.error(
      "MARKTBLATT_TRACKING_CLEANUP: START_FAILED"
    );
  }
}

export const streamTimeout = 5000;

export default async function handleRequest(
  request,
  responseStatusCode,
  responseHeaders,
  reactRouterContext,
) {
  addDocumentResponseHeaders(request, responseHeaders);
  const userAgent = request.headers.get("user-agent");
  const callbackName = isbot(userAgent ?? "") ? "onAllReady" : "onShellReady";

  return new Promise((resolve, reject) => {
    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter context={reactRouterContext} url={request.url} />,
      {
        [callbackName]: () => {
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");
          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          );
          pipe(body);
        },
        onShellError(error) {
          reject(error);
        },
        onError(error) {
          responseStatusCode = 500;
          console.error(error);
        },
      },
    );

    // Automatically timeout the React renderer after 6 seconds, which ensures
    // React has enough time to flush down the rejected boundary contents
    setTimeout(abort, streamTimeout + 1000);
  });
}
