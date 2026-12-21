export const BUSINESS_CUSTOMER_TAG = "Business Kunde";

const ALLOWED_SHOP = "0yr6cb-b4.myshopify.com";

async function readGraphql(response) {
  const result = await response.json();

  if (
    !response.ok ||
    result.errors?.length ||
    !result.data
  ) {
    throw new Error(
      "Kunden-Tag-Abfrage fehlgeschlagen."
    );
  }

  return result.data;
}

async function verifyShop(admin, shop) {
  if (shop !== ALLOWED_SHOP) {
    throw new Error(
      "Ungueltige Marktblatt-Shop-Zuordnung."
    );
  }

  const response = await admin.graphql(`
    #graphql
    query VerifyCustomerTagShop {
      shop {
        myshopifyDomain
      }
    }
  `);

  const data = await readGraphql(response);

  if (data.shop?.myshopifyDomain !== ALLOWED_SHOP) {
    throw new Error(
      "Shop konnte nicht verifiziert werden."
    );
  }
}

async function readCustomerTags(admin, customerId) {
  const response = await admin.graphql(
    `#graphql
      query ReadBusinessCustomerTags($id: ID!) {
        customer(id: $id) {
          id
          tags
        }
      }
    `,
    {
      variables: {
        id: customerId,
      },
    }
  );

  const data = await readGraphql(response);

  if (
    data.customer?.id !== customerId ||
    !Array.isArray(data.customer.tags)
  ) {
    throw new Error(
      "Kundenkonto konnte nicht verifiziert werden."
    );
  }

  return data.customer.tags;
}

function hasBusinessTag(tags) {
  return tags.some(
    (tag) =>
      typeof tag === "string" &&
      tag.toLowerCase() ===
        BUSINESS_CUSTOMER_TAG.toLowerCase()
  );
}

export async function applyBusinessCustomerTag({
  admin,
  shop,
  customerId,
  decision,
  complete = false,
  dryRun = true,
}) {
  if (
    !admin ||
    typeof admin.graphql !== "function"
  ) {
    throw new Error(
      "Admin-Verbindung fehlt."
    );
  }

  if (
    typeof customerId !== "string" ||
    !/^gid:\/\/shopify\/Customer\/\d+$/.test(customerId)
  ) {
    throw new Error(
      "Ungueltige Kunden-ID."
    );
  }

  if (
    !["add", "remove", "unchanged"].includes(decision)
  ) {
    throw new Error(
      "Ungueltige Tag-Entscheidung."
    );
  }

  if (
    complete !== true ||
    decision === "unchanged"
  ) {
    return {
      success: true,
      changed: false,
      decision: "unchanged",
    };
  }

  await verifyShop(admin, shop);

  const existingTags =
    await readCustomerTags(admin, customerId);

  const alreadyPresent =
    hasBusinessTag(existingTags);

  const shouldBePresent =
    decision === "add";

  if (alreadyPresent === shouldBePresent) {
    return {
      success: true,
      changed: false,
      decision,
      tagPresent: alreadyPresent,
    };
  }

  if (dryRun !== false) {
    return {
      success: true,
      changed: false,
      wouldChange: true,
      dryRun: true,
      decision,
      tagPresent: alreadyPresent,
    };
  }

  const mutation = shouldBePresent
    ? `#graphql
      mutation AddBusinessCustomerTag(
        $id: ID!,
        $tags: [String!]!
      ) {
        tagsAdd(id: $id, tags: $tags) {
          node { id }
          userErrors { field message }
        }
      }
    `
    : `#graphql
      mutation RemoveBusinessCustomerTag(
        $id: ID!,
        $tags: [String!]!
      ) {
        tagsRemove(id: $id, tags: $tags) {
          node { id }
          userErrors { field message }
        }
      }
    `;

  const response = await admin.graphql(
    mutation,
    {
      variables: {
        id: customerId,
        tags: shouldBePresent
          ? [BUSINESS_CUSTOMER_TAG]
          : existingTags.filter(
              (tag) =>
                tag.toLowerCase() ===
                BUSINESS_CUSTOMER_TAG.toLowerCase()
            ),
      },
    }
  );

  const data = await readGraphql(response);

  const payload = shouldBePresent
    ? data.tagsAdd
    : data.tagsRemove;

  if (
    !payload ||
    !Array.isArray(payload.userErrors) ||
    payload.userErrors.length > 0 ||
    payload.node?.id !== customerId
  ) {
    throw new Error(
      "Kunden-Tag konnte nicht geaendert werden."
    );
  }

  const verifiedTags =
    await readCustomerTags(admin, customerId);

  const tagPresent =
    hasBusinessTag(verifiedTags);

  if (tagPresent !== shouldBePresent) {
    throw new Error(
      "Kunden-Tag konnte nicht bestaetigt werden."
    );
  }

  return {
    success: true,
    changed: true,
    decision,
    tagPresent,
  };
}
