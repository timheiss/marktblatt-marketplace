const definePackage = (
  name,
  limit,
  rank,
  productId,
  variantIds
) => Object.freeze({
  name,
  limit,
  rank,
  productId: `gid://shopify/Product/${productId}`,
  variantIds: Object.freeze(
    variantIds.map(
      (id) => `gid://shopify/ProductVariant/${id}`
    )
  ),
});

export const MARKTBLATT_PACKAGES = Object.freeze({
  starter: definePackage(
    "Starter",
    10,
    1,
    "16560931012953",
    [
      "59259577205081",
      "59259577041241",
    ]
  ),

  business: definePackage(
    "Business",
    100,
    2,
    "16585043738969",
    [
      "59339365712217",
      "59339365679449",
    ]
  ),

  professional: definePackage(
    "Professional",
    250,
    3,
    "16583470088537",
    [
      "59329012466009",
      "59329012269401",
    ]
  ),

  enterprise: definePackage(
    "Enterprise",
    600,
    4,
    "16583496532313",
    [
      "59329214447961",
      "59329214644569",
    ]
  ),
});

function normalizeShopifyId(value, resource) {
  if (typeof value !== "string") {
    return null;
  }

  const id = value.trim();

  if (/^\d+$/.test(id)) {
    return `gid://shopify/${resource}/${id}`;
  }

  const pattern = new RegExp(
    `^gid://shopify/${resource}/\\d+$`
  );

  return pattern.test(id) ? id : null;
}

export function identifyMarktblattPackage(
  productId,
  variantId
) {
  const normalizedProductId =
    normalizeShopifyId(productId, "Product");

  const normalizedVariantId =
    normalizeShopifyId(variantId, "ProductVariant");

  if (!normalizedProductId || !normalizedVariantId) {
    return null;
  }

  return Object.values(MARKTBLATT_PACKAGES).find(
    (item) =>
      item.productId === normalizedProductId &&
      item.variantIds.includes(normalizedVariantId)
  ) ?? null;
}

export function identifyMarktblattPackageFromMetadata(
  metadata
) {
  if (!metadata || typeof metadata !== "object") {
    return null;
  }

  return identifyMarktblattPackage(
    metadata.shopify_product_id,
    metadata.shopify_product_variant_id
  );
}
