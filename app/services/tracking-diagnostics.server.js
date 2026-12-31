const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

const EXPECTED_PUBLICATION =
  "gid://shopify/Publication/342834905433";

export async function readTrackingDiagnostics({
  admin,
  shop,
  env = process.env,
}) {
  if (shop !== ALLOWED_SHOP) {
    throw new Error("invalid_shop");
  }

  const response = await admin.graphql(
    `#graphql
    query MarktblattTrackingConfiguration {
      shop {
        myshopifyDomain
      }
      currentAppInstallation {
        accessScopes {
          handle
        }
      }
      publications(first: 100) {
        nodes {
          id
          name
        }
        pageInfo {
          hasNextPage
        }
      }
    }`,
    {
      signal: AbortSignal.timeout(8000),
      tries: 1,
    }
  );

  if (!response.ok) {
    throw new Error("diagnostics_unavailable");
  }

  const payload = await response.json();

  if (
    payload.errors?.length ||
    !payload.data ||
    payload.data.shop?.myshopifyDomain !== ALLOWED_SHOP ||
    !Array.isArray(
      payload.data.currentAppInstallation?.accessScopes
    ) ||
    !Array.isArray(payload.data.publications?.nodes) ||
    payload.data.publications?.pageInfo?.hasNextPage !== false
  ) {
    throw new Error("diagnostics_incomplete");
  }

  const scopes = new Set(
    payload.data.currentAppInstallation.accessScopes
      .map((scope) => scope.handle)
  );

  const publications = payload.data.publications.nodes.map(
    ({ id, name }) => ({ id, name })
  );

  const publication = publications.find(
    (entry) => entry.id === EXPECTED_PUBLICATION
  );

  const configuredPublication =
    env.MARKTBLATT_TRACKING_PUBLICATION_ID;

  const shopCorrect =
    env.MARKTBLATT_SHOP === ALLOWED_SHOP;

  const proxyScope = scopes.has("write_app_proxy");

  const publicationScope =
    scopes.has("read_publications");

  const publicationCorrect =
    configuredPublication === EXPECTED_PUBLICATION &&
    Boolean(publication) &&
    ["online store", "onlineshop"].includes(
      publication.name?.trim().toLowerCase()
    );

  return {
    success: true,
    ready:
      shopCorrect &&
      proxyScope &&
      publicationScope &&
      publicationCorrect,
    shop,
    shopCorrect,
    proxyScope,
    publicationScope,
    publicationCorrect,
    publicationId: configuredPublication ?? null,
    publicationName: publication?.name ?? null,
    publications,
    trackingEnabled:
      env.MARKTBLATT_TRACKING_ENABLED === "true",
    cleanupEnabled:
      env.MARKTBLATT_TRACKING_CLEANUP_ENABLED === "true",
  };
}