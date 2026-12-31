import {
  createTrackingOperationLimit,
} from "./tracking-operation-limit.server.js";

export const TRACKING_PUBLICATION_CONFIG = Object.freeze({
  positiveTtlMs: 60_000,
  negativeTtlMs: 15_000,
  maxCacheEntries: 2_000,
  maxConcurrentChecks: 4,
  requestTimeoutMs: 8_000,
});

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

const PRODUCT_PATTERN =
  /^gid:\/\/shopify\/Product\/[1-9]\d{0,19}$/;

const CUSTOMER_PATTERN =
  /^gid:\/\/shopify\/Customer\/[1-9]\d{0,19}$/;

const PUBLICATION_PATTERN =
  /^gid:\/\/shopify\/Publication\/[1-9]\d{0,19}$/;

const PRODUCT_QUERY = `#graphql
  query MarktblattTrackingProduct(
    $id: ID!
    $publicationId: ID!
  ) {
    product(id: $id) {
      id
      status

      publishedOnPublication(
        publicationId: $publicationId
      )

      marketplaceProductId: metafield(
        namespace: "marktblatt"
        key: "marketplace_product_id"
      ) {
        value
      }

      marketplaceCustomerId: metafield(
        namespace: "marktblatt"
        key: "marketplace_customer_id"
      ) {
        value
      }

      externalUrl: metafield(
        namespace: "custom"
        key: "external_url"
      ) {
        value
      }
    }
  }
`;

function denied(reason) {
  return {
    eligible: false,
    reason,
  };
}

function validExternalUrl(value) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 4096
  ) {
    return false;
  }

  try {
    const url = new URL(value);

    return (
      ["https:", "http:"].includes(url.protocol) &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function createTrackingPublicationService({
  db,
  now = Date.now,
} = {}) {
  if (
    !db ||
    typeof db.marketplaceProduct?.findUnique !== "function"
  ) {
    throw new TypeError("Invalid database client.");
  }

  const databaseLimit = createTrackingOperationLimit({
    maxConcurrent: 16,
    timeoutMs: 3000,
  });

  const cache = new Map();
  const inFlight = new Map();

  function saveCache(key, result) {
    const ttl = result.eligible
      ? TRACKING_PUBLICATION_CONFIG.positiveTtlMs
      : TRACKING_PUBLICATION_CONFIG.negativeTtlMs;

    cache.delete(key);

    cache.set(key, {
      result,
      expiresAt: now() + ttl,
    });

    while (
      cache.size >
      TRACKING_PUBLICATION_CONFIG.maxCacheEntries
    ) {
      cache.delete(cache.keys().next().value);
    }
  }

  async function checkRemote({
    admin,
    product,
    publicationId,
  }) {
    try {
      const signal = AbortSignal.timeout(
        TRACKING_PUBLICATION_CONFIG.requestTimeoutMs
      );

      const response = await admin.graphql(
        PRODUCT_QUERY,
        {
          variables: {
            id: product.shopifyProductId,
            publicationId,
          },
          signal,
          tries: 1,
        }
      );

      if (!response?.ok) {
        return denied("publication_api_error");
      }

      const data = await response.json();

      if (signal.aborted) {
        return denied("publication_api_timeout");
      }

      if (
        data?.errors?.length ||
        !data?.data ||
        !Object.hasOwn(data.data, "product")
      ) {
        return denied("publication_api_error");
      }

      const remote = data.data.product;

      if (!remote) {
        return denied("remote_product_missing");
      }

      if (remote.id !== product.shopifyProductId) {
        return denied("product_id_mismatch");
      }

      if (remote.status !== "ACTIVE") {
        return denied("remote_product_inactive");
      }

      if (remote.publishedOnPublication !== true) {
        return denied("not_published");
      }

      if (
        remote.marketplaceProductId?.value !== product.id ||
        remote.marketplaceCustomerId?.value !== product.customerId
      ) {
        return denied("ownership_mismatch");
      }

      if (!validExternalUrl(remote.externalUrl?.value)) {
        return denied("invalid_external_url");
      }

      return {
        eligible: true,
        reason: "published",
        productId: product.id,
        customerId: product.customerId,
        shopifyProductId: product.shopifyProductId,
      };
    } catch {
      return denied("publication_api_error");
    }
  }

  async function check({
    shop,
    admin,
    shopifyProductId,
    publicationId,
  } = {}) {
    if (shop !== ALLOWED_SHOP) {
      return denied("invalid_shop");
    }

    if (
      !admin ||
      typeof admin.graphql !== "function"
    ) {
      return denied("missing_admin_client");
    }

    if (
      typeof shopifyProductId !== "string" ||
      !PRODUCT_PATTERN.test(shopifyProductId)
    ) {
      return denied("invalid_product_id");
    }

    if (
      typeof publicationId !== "string" ||
      !PUBLICATION_PATTERN.test(publicationId)
    ) {
      return denied("invalid_publication_id");
    }

    let product;

    try {
      product = await databaseLimit.run(() => db.marketplaceProduct.findUnique({
        where: {
          shopifyProductId,
        },
        select: {
          id: true,
          customerId: true,
          shopifyProductId: true,
          status: true,
          adminLocked: true,
          vendorStatusChangePending: true,
          updatedAt: true,
        },
      }));
    } catch {
      return denied("database_error");
    }

    if (!product) {
      return denied("product_not_found");
    }

    if (
      product.status !== "active" ||
      product.adminLocked !== false
    ) {
      return denied("local_product_ineligible");
    }

    if (product.vendorStatusChangePending !== false) {
      return denied("status_change_pending");
    }

    if (
      product.shopifyProductId !== shopifyProductId ||
      typeof product.id !== "string" ||
      !product.id ||
      typeof product.customerId !== "string" ||
      !CUSTOMER_PATTERN.test(product.customerId) ||
      !(product.updatedAt instanceof Date) ||
      !Number.isFinite(product.updatedAt.getTime())
    ) {
      return denied("invalid_product_mapping");
    }

    const key = JSON.stringify([
      shop,
      publicationId,
      shopifyProductId,
      product.id,
      product.customerId,
      product.updatedAt.toISOString(),
    ]);

    const cached = cache.get(key);

    if (cached) {
      if (cached.expiresAt > now()) {
        return { ...cached.result };
      }

      cache.delete(key);
    }

    const existing = inFlight.get(key);

    if (existing) {
      return { ...(await existing) };
    }

    if (
      inFlight.size >=
      TRACKING_PUBLICATION_CONFIG.maxConcurrentChecks
    ) {
      return denied("publication_check_busy");
    }

    const task = checkRemote({
      admin,
      product,
      publicationId,
    }).then((result) => {
      saveCache(key, result);
      return result;
    });

    inFlight.set(key, task);

    try {
      return { ...(await task) };
    } finally {
      inFlight.delete(key);
    }
  }

  return Object.freeze({
    check,
  });
}
