import {
  findMarktblattCategory,
} from "../marktblatt-taxonomy.server.js";

export function buildVendorProductTag(vendorProfile) {
  if (
    vendorProfile?.verificationStatus !== "verified" ||
    typeof vendorProfile.verificationCompanyName !== "string"
  ) {
    return null;
  }

  const name =
    vendorProfile.verificationCompanyName.trim();

  if (
    !name ||
    [...name].length > 255 ||
    /[,\u0000-\u001f\u007f]/u.test(name) ||
    /^mb:/i.test(name)
  ) {
    return null;
  }

  return name;
}

export async function addVendorProductTag({
  admin,
  productId,
  tag,
  tags,
}) {
  const requestedTags =
    Array.isArray(tags)
      ? tags
      : tag
        ? [tag]
        : [];

  if (requestedTags.length === 0) {
    return { success: true, skipped: true };
  }

  if (
    typeof admin?.graphql !== "function" ||
    typeof productId !== "string" ||
    !/^gid:\/\/shopify\/Product\/\d+$/.test(productId)
  ) {
    throw new Error(
      "Anbieter-Tag konnte nicht zugeordnet werden."
    );
  }

  const response = await admin.graphql(
    `#graphql
      mutation AddMarketplaceVendorTag(
        $id: ID!,
        $tags: [String!]!
      ) {
        tagsAdd(id: $id, tags: $tags) {
          node { id }
          userErrors { field message }
        }
      }
    `,
    {
      variables: {
        id: productId,
        tags: requestedTags,
      },
    }
  );

  const result = await response.json();
  const payload = result.data?.tagsAdd;

  if (
    !response.ok ||
    result.errors?.length ||
    !payload ||
    !Array.isArray(payload.userErrors) ||
    payload.userErrors.length ||
    payload.node?.id !== productId
  ) {
    throw new Error(
      "Anbieter-Tag konnte nicht hinzugefügt werden."
    );
  }

  return { success: true, skipped: false };
}


/*
 * Anbietername aus der verifizierten Shop-Domain.
 * Nur eindeutig unterstuetzte Domainendungen verwenden.
 */
export function buildVendorDomainTag(vendorProfile) {
  if (
    vendorProfile?.verificationStatus !== "verified" ||
    typeof vendorProfile.verificationShopUrl !== "string"
  ) {
    return null;
  }

  try {
    const raw = vendorProfile.verificationShopUrl.trim();

    if (!raw) return null;

    const url = new URL(
      /^https?:\/\//i.test(raw)
        ? raw
        : `https://${raw}`
    );

    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port
    ) {
      return null;
    }

    const hostname = url.hostname
      .toLowerCase()
      .replace(/\.$/, "");

    const labels = hostname.split(".");

    if (
      labels.length < 2 ||
      labels.some(label =>
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
      )
    ) {
      return null;
    }

    const hostedPlatforms = [
      "myshopify.com",
      "wordpress.com",
      "wixsite.com",
      "shopify.com",
      "github.io",
      "webflow.io",
      "vercel.app",
      "netlify.app",
      "onrender.com",
      "blogspot.com",
    ];

    if (
      hostedPlatforms.some(domain =>
        hostname === domain ||
        hostname.endsWith(`.${domain}`)
      )
    ) {
      return null;
    }

    const doubleSuffixes = new Set([
      "co.uk",
      "org.uk",
      "com.au",
      "net.au",
      "co.nz",
      "co.jp",
      "com.br",
      "com.tr",
    ]);

    const singleSuffixes = new Set([
      "de", "com", "net", "org", "eu",
      "at", "ch", "fr", "nl", "be",
      "it", "es", "pt", "dk", "se",
      "no", "fi", "pl", "cz", "sk",
      "lu", "ie", "ca", "us",
      "shop", "store", "online",
      "biz", "info",
    ]);

    const lastTwo = labels.slice(-2).join(".");
    const last = labels.at(-1);

    const suffixLength =
      doubleSuffixes.has(lastTwo)
        ? 2
        : singleSuffixes.has(last)
          ? 1
          : 0;

    if (
      suffixLength === 0 ||
      labels.length <= suffixLength
    ) {
      return null;
    }

    const name =
      labels[labels.length - suffixLength - 1];

    if (!name || name.startsWith("xn--")) {
      return null;
    }

    return name;

  } catch {
    return null;
  }
}

/*
 * Sichtbarer Name der gespeicherten Hauptkategorie.
 */
export function buildMainCategoryProductTag(categoryId) {
  if (typeof categoryId !== "string") {
    return null;
  }

  const category =
    findMarktblattCategory(categoryId.trim());

  if (
    !category ||
    category.secondary === true ||
    typeof category.name !== "string"
  ) {
    return null;
  }

  const name = category.name
    .trim()
    .replace(/\s*,\s*/g, " & ");

  if (
    !name ||
    [...name].length > 255 ||
    /[,\u0000-\u001f\u007f]/u.test(name)
  ) {
    return null;
  }

  return name;
}

/*
 * Gemeinsame Produkt-Tags.
 */
export function buildMarketplaceProductTags({
  vendorProfile,
  categoryId,
}) {
  const tags = [
    buildVendorProductTag(vendorProfile),
    buildVendorDomainTag(vendorProfile),
    buildMainCategoryProductTag(categoryId),
  ].filter(Boolean);

  const unique = new Map();

  for (const tag of tags) {
    const key = tag.toLowerCase();

    if (!unique.has(key)) {
      unique.set(key, tag);
    }
  }

  return [...unique.values()];
}
