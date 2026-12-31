import {
  validateTrackingEvent,
  getTrackingDate,
  getTrackingEventExpiry,
  TRACKING_EVENT_TYPES,
} from "./tracking-core.server.js";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

const TRANSACTION_OPTIONS = Object.freeze({
  maxWait: 2000,
  timeout: 5000,
  isolationLevel: "Serializable",
});

export const TRACKING_STORAGE_RETRY_CONFIG = Object.freeze({
  maxAttempts: 3,
  minDelayMs: 50,
  maxDelayMs: 150,
});

const CUSTOMER_PATTERN =
  /^gid:\/\/shopify\/Customer\/[1-9]\d{0,19}$/;

function rejected(reason) {
  return {
    accepted: false,
    counted: false,
    reason,
  };
}

export function createTrackingStorageService({
  db,
  now = () => new Date(),
  sleep = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
} = {}) {
  if (
    !db ||
    typeof db.$transaction !== "function"
  ) {
    throw new TypeError("Invalid database client.");
  }

  async function record({
    shop,
    payload,
    publication,
  } = {}) {
    if (shop !== ALLOWED_SHOP) {
      return rejected("invalid_shop");
    }

    const validation = validateTrackingEvent(payload);

    if (!validation.valid) {
      return rejected(validation.reason);
    }

    const event = validation.event;

    if (
      publication?.eligible !== true ||
      publication.shopifyProductId !==
        event.shopifyProductId ||
      typeof publication.productId !== "string" ||
      !publication.productId ||
      typeof publication.customerId !== "string" ||
      !CUSTOMER_PATTERN.test(publication.customerId)
    ) {
      return rejected("invalid_publication");
    }

    try {
      const receivedAt = now();

      const date = getTrackingDate(receivedAt);

      const expiresAt =
        getTrackingEventExpiry(receivedAt);

      const counter =
        event.eventType ===
          TRACKING_EVENT_TYPES.PRODUCT_VIEW
          ? "productViews"
          : "outboundClicks";

      for (
        let attempt = 1;
        attempt <= TRACKING_STORAGE_RETRY_CONFIG.maxAttempts;
        attempt++
      ) {
        try {
          return await db.$transaction(
        async (tx) => {
          const product =
            await tx.marketplaceProduct.findUnique({
              where: {
                shopifyProductId:
                  event.shopifyProductId,
              },
              select: {
                id: true,
                customerId: true,
                shopifyProductId: true,
                status: true,
                adminLocked: true,
                vendorStatusChangePending: true,
              },
            });

          if (
            !product ||
            product.id !== publication.productId ||
            product.customerId !==
              publication.customerId ||
            product.shopifyProductId !==
              event.shopifyProductId ||
            product.status !== "active" ||
            product.adminLocked !== false ||
            product.vendorStatusChangePending !== false
          ) {
            return rejected("product_ineligible");
          }

          const inserted =
            await tx.marketplaceTrackingEvent.createMany({
              data: [{
                eventId: event.eventId,
                productId: product.id,
                eventType: event.eventType,
                createdAt: receivedAt,
                expiresAt,
              }],
              skipDuplicates: true,
            });

          if (inserted.count === 0) {
            return {
              accepted: true,
              counted: false,
              reason: "duplicate_event",
            };
          }

          if (inserted.count !== 1) {
            throw new Error(
              "Unexpected tracking event insert count."
            );
          }

          const existing =
            await tx.marketplaceProductStatistics.findUnique({
              where: {
                productId_date: {
                  productId: product.id,
                  date,
                },
              },
              select: {
                customerId: true,
              },
            });

          if (
            existing &&
            existing.customerId !== product.customerId
          ) {
            throw new Error(
              "Statistics ownership mismatch."
            );
          }

          await tx.marketplaceProductStatistics.upsert({
            where: {
              productId_date: {
                productId: product.id,
                date,
              },
            },

            create: {
              productId: product.id,
              customerId: product.customerId,
              date,
              productViews:
                counter === "productViews" ? 1 : 0,
              outboundClicks:
                counter === "outboundClicks" ? 1 : 0,
            },

            update: {
              [counter]: {
                increment: 1,
              },
            },
          });

          return {
            accepted: true,
            counted: true,
            reason: "recorded",
          };
        },
            TRANSACTION_OPTIONS
          );
        } catch (error) {
          if (error?.code !== "P2034") {
            return rejected("storage_error");
          }

          if (
            attempt >=
            TRACKING_STORAGE_RETRY_CONFIG.maxAttempts
          ) {
            return rejected("transaction_conflict");
          }

          const {
            minDelayMs,
            maxDelayMs,
          } = TRACKING_STORAGE_RETRY_CONFIG;

          const delay = minDelayMs + Math.floor(
            random() * (maxDelayMs - minDelayMs + 1)
          );

          await sleep(delay);
        }
      }

      return rejected("transaction_conflict");
    } catch {
      return rejected("storage_error");
    }
  }

  return Object.freeze({
    record,
  });
}
