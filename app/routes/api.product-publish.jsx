import {
  buildMarketplaceProductTags,
} from "../services/vendor-product-tag.server.js";

import { getShippingOriginLabel } from "../services/shipping-origin.server";
import db from "../db.server";
import sanitizeHtml from "sanitize-html";
import {
  authenticate,
  unauthenticated,
} from "../shopify.server";

/*
 * =========================================================
 * VERTRIEBSKANÄLE
 * =========================================================
 *
 * Neue Marktblatt-Produkte werden automatisch auf diesen
 * Vertriebskanälen veröffentlicht, sofern die jeweilige
 * Publication im echten Marktblatt-Shop vorhanden ist.
 */

const TARGET_PUBLICATIONS = [
  "onlineshop",
  "online store",
  "google & youtube",
  "facebook & instagram",
];

function normalizePublicationName(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

/*
 * =========================================================
 * HTML SICHER BEREINIGEN
 * =========================================================
 */

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}


/*
 * =========================================================
 * PREIS NORMALISIEREN
 * =========================================================
 */

function normalizePrice(value) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return null;
  }

  let price = String(value)
    .trim()
    .replace(/\s/g, "");

  if (
    price.includes(",") &&
    !price.includes(".")
  ) {
    price = price.replace(",", ".");
  }

  const number = Number(price);

  if (
    !Number.isFinite(number) ||
    number < 0
  ) {
    return null;
  }

  return number.toFixed(2);
}


/*
 * =========================================================
 * BILDER AUS DATENBANK LESEN
 * =========================================================
 */

function parseImages(value) {
  if (!value) {
    return [];
  }

  try {
    const images = JSON.parse(value);

    return Array.isArray(images)
      ? images
      : [];
  } catch {
    return [];
  }
}


/*
 * =========================================================
 * BILDER FÃƒÅ“R SHOPIFY VORBEREITEN
 * =========================================================
 */

function prepareMedia(product) {
  const images = parseImages(product.images);

  const variants = Array.isArray(product.variants)
    ? product.variants
    : [];

  const seen = new Set();
  const media = [];

  function addImage(image) {
    if (!image || typeof image !== "string") {
      return;
    }

    try {
      const url = new URL(image);

      if (!["http:", "https:"].includes(url.protocol)) {
        return;
      }

      if (seen.has(url.href)) {
        return;
      }

      seen.add(url.href);

media.push({
  originalSource: url.href,
  mediaContentType: "IMAGE",
  alt: `Marktblatt-Bild-${media.length + 1}`,
});
    } catch {
      // Ungültige Bild-URL ignorieren.
    }
  }

  /*
   * Bisherige allgemeine Produktbilder übernehmen.
   * Maximal fünf allgemeine Bilder.
   */
for (const image of images.slice(0, 3)) {
  addImage(image);
}

  /*
   * Zusätzlich sämtliche Variantenbilder übernehmen.
   * Doppelte Bild-URLs werden automatisch übersprungen.
   */
  for (const variant of variants) {
    addImage(variant?.image);
  }

  return media;
}

/*
 * =========================================================
 * SHOPIFY TAXONOMIEATTRIBUTE AUS DATENBANK LESEN
 * =========================================================
 */

function parseShopifyTaxonomyAttributes(value) {
  if (!value) {
    return [];
  }

  try {
    const attributes =
      typeof value === "string"
        ? JSON.parse(value)
        : value;

    if (!Array.isArray(attributes)) {
      return [];
    }

    return attributes
      .map((attribute) => {
const attributeId =
  String(
    attribute?.attributeId || ""
  ).trim();

        const attributeName =
          String(
            attribute?.attributeName || ""
          ).trim();

        const values =
          Array.isArray(attribute?.values)
            ? attribute.values
                .map((item) => ({
                  id:
                    String(
                      item?.id || ""
                    ).trim(),

                  name:
                    String(
                      item?.name || ""
                    ).trim(),
                }))
                .filter(
                  (item) =>
                    item.id &&
                    item.name
                )
            : [];

        if (
          !attributeName ||
          !values.length
        ) {
          return null;
        }

return {
  attributeId,
  attributeName,
  values,
};
      })
      .filter(Boolean);
  } catch (error) {
    console.error(
      "SHOPIFY TAXONOMY ATTRIBUTES PARSE ERROR:",
      error
    );

    return [];
  }
}

/*
 * =========================================================
 * SHOPIFY STANDARD-METAOBJECT SUCHEN
 * =========================================================
 *
 * Ein Shopify-Taxonomie-Wert wird ÃƒÂ¼ber das Feld
 * "taxonomy_reference" mit einem Standard-Metaobject
 * verbunden.
 */

async function findShopifyTaxonomyMetaobject(
  admin,
  metaobjectType,
  taxonomyValueId,
  taxonomyValueName = null
) {
  if (
    !admin ||
    !metaobjectType ||
    !taxonomyValueId
  ) {
    return null;
  }

  /*
   * =======================================================
   * 1. VORHANDENES METAOBJECT SUCHEN
   * =======================================================
   */

  const response =
    await admin.graphql(
      `#graphql
        query FindTaxonomyMetaobject(
          $type: String!
        ) {
          metaobjects(
            type: $type
            first: 100
          ) {
            nodes {
              id
              handle
              type
              displayName

              taxonomyReference:
                field(
                  key: "taxonomy_reference"
                ) {
                  value
                }

colorTaxonomyReference:
  field(
    key: "color_taxonomy_reference"
  ) {
    value
  }

            }
          }
        }
      `,
      {
        variables: {
          type: metaobjectType,
        },
      }
    );

  const result =
    await response.json();

  if (result?.errors?.length) {
    console.error(
      "SHOPIFY METAOBJECT LOOKUP ERRORS:",
      result.errors
    );

    return null;
  }

  const metaobjects =
    result?.data
      ?.metaobjects
      ?.nodes || [];

const existingMetaobject =
  metaobjects.find(
    (metaobject) => {
      /*
       * Normale Shopify-Taxonomie-Metaobjects:
       * taxonomy_reference enthÃƒÂ¤lt eine einzelne
       * TaxonomyValue-GID.
       */
      if (
        metaobject
          ?.taxonomyReference
          ?.value ===
        taxonomyValueId
      ) {
        return true;
      }

      /*
       * Color Pattern ist ein Sonderfall:
       * color_taxonomy_reference ist eine Liste
       * von TaxonomyValue-GIDs.
       */
      const colorReferenceValue =
        metaobject
          ?.colorTaxonomyReference
          ?.value;

      if (!colorReferenceValue) {
        return false;
      }

      try {
        const colorReferences =
          JSON.parse(
            colorReferenceValue
          );

        return (
          Array.isArray(colorReferences) &&
          colorReferences.includes(
            taxonomyValueId
          )
        );
      } catch {
        return false;
      }
    }
  ) || null;

  if (existingMetaobject) {
    console.log(
      "SHOPIFY TAXONOMY METAOBJECT FOUND:",
      {
        metaobjectType,
        taxonomyValueId,
        metaobjectId:
          existingMetaobject.id,
        displayName:
          existingMetaobject.displayName,
      }
    );

    return existingMetaobject;
  }


  /*
   * =======================================================
   * 2. FEHLENDES STANDARD-METAOBJECT ERSTELLEN
   * =======================================================
   *
   * Vorerst ausschlieÃƒÅ¸lich Fabric.
   *
   * FÃƒÂ¼r shopify--fabric wurden die Pflichtfelder
   * label und taxonomy_reference ÃƒÂ¼ber die echte
   * Shopify-Definition bestÃƒÂ¤tigt.
   */

  /*
   * =======================================================
   * METAOBJECT-DEFINITION DYNAMISCH LADEN
   * =======================================================
   */

  const definitionResponse =
    await admin.graphql(
      `#graphql
        query TaxonomyMetaobjectDefinition(
          $type: String!
        ) {
          metaobjectDefinitionByType(
            type: $type
          ) {
            id
            name
            type

            fieldDefinitions {
              key
              name
              required

              type {
                name
              }

              validations {
                name
                value
              }
            }
          }
        }
      `,
      {
        variables: {
          type: metaobjectType,
        },
      }
    );

  const definitionResult =
    await definitionResponse.json();

  if (definitionResult?.errors?.length) {
    console.error(
      "SHOPIFY METAOBJECT DEFINITION ERRORS:",
      definitionResult.errors
    );

    return null;
  }

  const metaobjectDefinition =
    definitionResult?.data
      ?.metaobjectDefinitionByType ||
    null;

console.log(
  "SHOPIFY TAXONOMY METAOBJECT DEFINITION:",
  JSON.stringify(
    {
      metaobjectType,
      definition: metaobjectDefinition,
    },
    null,
    2
  )
);

const isColorPattern =
  metaobjectType ===
  "shopify--color-pattern";

const fieldDefinitions =
  Array.isArray(
    metaobjectDefinition?.fieldDefinitions
  )
    ? metaobjectDefinition.fieldDefinitions
    : [];

const labelField =
  fieldDefinitions.find(
    (field) =>
      field?.key === "label"
  ) || null;

const taxonomyReferenceField =
  fieldDefinitions.find(
    (field) =>
      field?.key ===
      "taxonomy_reference"
  ) || null;

const supportsSimpleTaxonomyMetaobject =
  Boolean(
    labelField &&
      taxonomyReferenceField &&
      taxonomyReferenceField
        ?.type
        ?.name ===
        "product_taxonomy_value_reference"
  );

if (
  (
    !supportsSimpleTaxonomyMetaobject &&
    !isColorPattern
  ) ||
  !taxonomyValueName
) {
  console.log(
    "SHOPIFY TAXONOMY METAOBJECT NOT SUPPORTED:",
    {
      metaobjectType,
      taxonomyValueId,
      taxonomyValueName,
      fieldDefinitions:
        fieldDefinitions.map(
          (field) => ({
            key: field?.key,
            required: field?.required,
            type:
              field?.type?.name,
          })
        ),
    }
  );

  return null;
}

  const createResponse =
    await admin.graphql(
      `#graphql
        mutation CreateTaxonomyMetaobject(
          $metaobject: MetaobjectCreateInput!
        ) {
          metaobjectCreate(
            metaobject: $metaobject
          ) {
            metaobject {
              id
              handle
              type
              displayName

              taxonomyReference:
                field(
                  key: "taxonomy_reference"
                ) {
                  value
                }
colorTaxonomyReference:
  field(
    key: "color_taxonomy_reference"
  ) {
    value
  }
            }

            userErrors {
              field
              message
              code
            }
          }
        }
      `,
      {
        variables: {
          metaobject: {
            type: metaobjectType,

           fields:
  isColorPattern
    ? [
        {
          key: "label",
          value:
            String(
              taxonomyValueName
            ).trim(),
        },

        /*
         * Shopify erwartet hier eine Liste.
         */
        {
          key:
            "color_taxonomy_reference",

          value:
            JSON.stringify([
              taxonomyValueId,
            ]),
        },

        /*
         * Ein normaler einzelner Farbwert
         * wird als "Solid" behandelt.
         *
         * Shopify Taxonomy:
         * Pattern -> Solid
         */
        {
          key:
            "pattern_taxonomy_reference",

          value:
            "gid://shopify/TaxonomyValue/2874",
        },
      ]
    : [
        {
          key: "label",
          value:
            String(
              taxonomyValueName
            ).trim(),
        },

        {
          key:
            "taxonomy_reference",

          value:
            taxonomyValueId,
        },
      ],
          },
        },
      }
    );

  const createResult =
    await createResponse.json();

  if (
    createResult?.errors?.length
  ) {
    console.error(
      "SHOPIFY METAOBJECT CREATE GRAPHQL ERRORS:",
      createResult.errors
    );

    return null;
  }

  const createErrors =
    createResult?.data
      ?.metaobjectCreate
      ?.userErrors || [];

  if (createErrors.length > 0) {
    console.error(
      "SHOPIFY METAOBJECT CREATE USER ERRORS:",
      createErrors
    );

    return null;
  }

  const createdMetaobject =
    createResult?.data
      ?.metaobjectCreate
      ?.metaobject || null;

  if (createdMetaobject?.id) {
    console.log(
      "SHOPIFY TAXONOMY METAOBJECT CREATED:",
      {
        metaobjectType,
        taxonomyValueId,
        taxonomyValueName,
        metaobjectId:
          createdMetaobject.id,
        displayName:
          createdMetaobject.displayName,
      }
    );
  }

  return createdMetaobject;
}

/*
 * =========================================================
 * SHOPIFY KATEGORIE-METAFIELDS VORBEREITEN
 * =========================================================
 */

async function prepareShopifyTaxonomyMetafields(
  admin,
  shopifyTaxonomyId,
  attributes
) {
  if (
    !admin ||
    !shopifyTaxonomyId ||
    !Array.isArray(attributes) ||
    !attributes.length
  ) {
    return [];
  }

  /*
   * =======================================================
   * 1. SHOPIFY-STANDARD-METAFIELD-DEFINITIONEN LADEN
   * =======================================================
   *
   * Keine Attribute mehr fest im Code hinterlegen.
   *
   * Shopify liefert uns selbst:
   * - Name
   * - Namespace
   * - Key
   * - Typ
   *
   * Beispiele:
   * Age group    -> shopify.age-group
   * Jewelry type -> shopify.jewelry-type
   * Color        -> shopify.color-pattern
   */

  /*
   * =======================================================
   * 1. KATEGORIE-METAFIELD-DEFINITIONEN LADEN
   * =======================================================
   *
   * Shopify liefert nur die Metafields, die fÃƒÂ¼r die
   * tatsÃƒÂ¤chlich erkannte Produktkategorie gelten.
   *
   * Dadurch funktioniert dies dynamisch fÃƒÂ¼r Schmuck,
   * Handys, Werkzeuge usw.
   */

  const definitionsResponse =
    await admin.graphql(
      `#graphql
        query CategoryMetafieldDefinitions(
          $constraintSubtype: MetafieldDefinitionConstraintSubtypeIdentifier!
        ) {
          metafieldDefinitions(
            ownerType: PRODUCT
            first: 100
            constraintSubtype: $constraintSubtype
          ) {
            nodes {
              id
              name
              namespace
              key

              type {
                name
              }

              validations {
                name
                value
              }
            }
          }
        }
      `,
      {
        variables: {
          constraintSubtype: {
            key: "category",
            value:
              shopifyTaxonomyId,
          },
        },
      }
    );

  const definitionsResult =
    await definitionsResponse.json();

  if (definitionsResult?.errors?.length) {
    console.error(
      "SHOPIFY CATEGORY METAFIELD DEFINITION ERRORS:",
      definitionsResult.errors
    );

    return [];
  }

  const productDefinitions =
    definitionsResult?.data
      ?.metafieldDefinitions
      ?.nodes || [];

console.log(
  "SHOPIFY CATEGORY METAFIELD DEFINITIONS:",
  productDefinitions.map(
    (definition) => ({
      name: definition.name,
      namespace: definition.namespace,
      key: definition.key,
      type: definition?.type?.name,
      validations:
        definition.validations,
    })
  )
);

  /*
   * =======================================================
   * NOCH NICHT AKTIVIERTE SHOPIFY-STANDARDTEMPLATES LADEN
   * =======================================================
   *
   * Falls ein Taxonomieattribut fÃƒÂ¼r die Produktkategorie
   * existiert, aber die entsprechende Metafield-Definition
   * im Shop noch nicht aktiviert wurde, kÃƒÂ¶nnen wir hier das
   * offizielle Shopify-Template finden.
   */

  const templatesResponse =
    await admin.graphql(
      `#graphql
        query CategoryStandardMetafieldTemplates(
          $constraintSubtype: MetafieldDefinitionConstraintSubtypeIdentifier!
        ) {
          standardMetafieldDefinitionTemplates(
            first: 250
            constraintSubtype: $constraintSubtype
            excludeActivated: true
          ) {
            nodes {
              id
              name
              namespace
              key
              ownerTypes

              type {
                name
              }
            }
          }
        }
      `,
      {
        variables: {
          constraintSubtype: {
            key: "category",
            value: shopifyTaxonomyId,
          },
        },
      }
    );

  const templatesResult =
    await templatesResponse.json();

  if (templatesResult?.errors?.length) {
    console.error(
      "SHOPIFY STANDARD METAFIELD TEMPLATE ERRORS:",
      templatesResult.errors
    );

    return [];
  }

  const standardTemplates =
    templatesResult?.data
      ?.standardMetafieldDefinitionTemplates
      ?.nodes || [];

  const metafields = [];

  /*
   * =======================================================
   * 2. ERKANNTE TAXONOMIEATTRIBUTE VERARBEITEN
   * =======================================================
   */

  for (const attribute of attributes) {
    const attributeName =
      String(
        attribute?.attributeName || ""
      ).trim();

    if (!attributeName) {
      continue;
    }

    /*
     * Passende Shopify-Standarddefinition anhand
     * des echten Attributnamens suchen.
     */

    let definition =
      productDefinitions.find(
        (item) =>
          String(item?.name || "")
            .trim()
            .toLowerCase() ===
          attributeName.toLowerCase()
      ) || null;

    /*
     * =====================================================
     * FEHLENDE SHOPIFY-STANDARDDEFINITION AKTIVIEREN
     * =====================================================
     */

    if (!definition) {
      const template =
        standardTemplates.find(
          (item) =>
            Array.isArray(item?.ownerTypes) &&
            item.ownerTypes.includes("PRODUCT") &&
            String(item?.name || "")
              .trim()
              .toLowerCase() ===
              attributeName.toLowerCase()
        ) || null;

      if (!template?.id) {
        console.log(
          "SHOPIFY STANDARD METAFIELD TEMPLATE NOT FOUND:",
          {
            attribute: attributeName,
          }
        );

        continue;
      }

      console.log(
        "SHOPIFY STANDARD METAFIELD ENABLING:",
        {
          attribute: attributeName,
          templateId: template.id,
          namespace: template.namespace,
          key: template.key,
          type: template?.type?.name,
        }
      );

      const enableResponse =
        await admin.graphql(
          `#graphql
            mutation EnableStandardMetafieldDefinition(
              $ownerType: MetafieldOwnerType!
              $id: ID!
            ) {
              standardMetafieldDefinitionEnable(
                ownerType: $ownerType
                id: $id
              ) {
                createdDefinition {
                  id
                  name
                  namespace
                  key

                  type {
                    name
                  }
                }

                userErrors {
                  field
                  message
                  code
                }
              }
            }
          `,
          {
            variables: {
              ownerType: "PRODUCT",
              id: template.id,
            },
          }
        );

      const enableResult =
        await enableResponse.json();

      if (enableResult?.errors?.length) {
        console.error(
          "SHOPIFY STANDARD METAFIELD ENABLE GRAPHQL ERRORS:",
          enableResult.errors
        );

        continue;
      }

      const enablePayload =
        enableResult?.data
          ?.standardMetafieldDefinitionEnable;

      const enableErrors =
        enablePayload?.userErrors || [];

      if (enableErrors.length) {
        console.error(
          "SHOPIFY STANDARD METAFIELD ENABLE USER ERRORS:",
          {
            attribute: attributeName,
            errors: enableErrors,
          }
        );

        continue;
      }

      definition =
        enablePayload?.createdDefinition ||
        null;

      if (!definition) {
        console.error(
          "SHOPIFY STANDARD METAFIELD ENABLE RETURNED NO DEFINITION:",
          {
            attribute: attributeName,
            templateId: template.id,
          }
        );

        continue;
      }

      /*
       * Auch fÃƒÂ¼r weitere Attribute derselben VerÃƒÂ¶ffentlichung
       * verfÃƒÂ¼gbar machen.
       */
      productDefinitions.push(definition);

      console.log(
        "SHOPIFY STANDARD METAFIELD ENABLED:",
        {
          attribute: attributeName,
          definitionId: definition.id,
          namespace: definition.namespace,
          key: definition.key,
          type: definition?.type?.name,
        }
      );
    }

    /*
     * Aktuell verarbeiten wir ausschlieÃƒÅ¸lich
     * Shopify-Standardfelder, die als Liste von
     * Metaobject-Referenzen gespeichert werden.
     */

    if (
      definition?.type?.name !==
      "list.metaobject_reference"
    ) {
      console.log(
        "SHOPIFY STANDARD METAFIELD TYPE NOT SUPPORTED:",
        {
          attribute:
            attributeName,

          namespace:
            definition.namespace,

          key:
            definition.key,

          type:
            definition?.type?.name,
        }
      );

      continue;
    }

    /*
     * =====================================================
     * 3. METAOBJECT-TYP ERMITTELN
     * =====================================================
     *
     * Shopify-Standardmetafields verwenden hier das
     * Schema:
     *
     * shopify.age-group
     *        -> shopify--age-group
     *
     * shopify.jewelry-type
     *        -> shopify--jewelry-type
     *
     * shopify.target-gender
     *        -> shopify--target-gender
     *
     * Color ist ein bestÃƒÂ¤tigter Sonderfall:
     *
     * shopify.color-pattern
     *        -> shopify--color-pattern
     */

    const metaobjectType =
      `shopify--${definition.key}`;

    const metaobjectIds = [];

    /*
     * =====================================================
     * 4. TAXONOMIEWERTE IN METAOBJECTS AUFLÃƒâ€“SEN
     * =====================================================
     */

    for (
      const taxonomyValue of
      attribute.values || []
    ) {
      if (!taxonomyValue?.id) {
        continue;
      }

      const metaobject =
        await findShopifyTaxonomyMetaobject(
          admin,
          metaobjectType,
          taxonomyValue.id,
          taxonomyValue.name
        );

      if (metaobject?.id) {
        metaobjectIds.push(
          metaobject.id
        );
      }
    }

    const uniqueIds = [
      ...new Set(metaobjectIds),
    ];

    if (!uniqueIds.length) {
      console.warn(
        "SHOPIFY TAXONOMY METAOBJECT NOT FOUND:",
        {
          attribute:
            attributeName,

          metaobjectType,

          values:
            attribute.values,
        }
      );

      continue;
    }

    /*
     * =====================================================
     * 5. SHOPIFY-METAFIELD ERZEUGEN
     * =====================================================
     */

    metafields.push({
      namespace:
        definition.namespace,

      key:
        definition.key,

      type:
        definition.type.name,

      value:
        JSON.stringify(uniqueIds),
    });

    console.log(
      "SHOPIFY TAXONOMY METAFIELD PREPARED:",
      {
        attribute:
          attributeName,

        namespace:
          definition.namespace,

        key:
          definition.key,

        metaobjectType,

        values:
          uniqueIds,
      }
    );
  }

  return metafields;
}

/*
 * =========================================================
 * GOOGLE-VARIANTENMETAFELDER VORBEREITEN
 * =========================================================
 *
 * Verwendet bevorzugt die bereits von unserer
 * Taxonomie-KI erkannten Shopify-Attribute.
 *
 * Es wird KEINE zweite KI-Abfrage durchgeführt.
 *
 * Google-Metafelder:
 *
 * mm-google-shopping.age_group
 * mm-google-shopping.gender
 * mm-google-shopping.condition
 * mm-google-shopping.mpn
 * mm-google-shopping.custom_label_0 (Marktblatt-Verkäufer-ID)
 */

function buildExternalSellerId(customerId) {
  const match = /^gid:\/\/shopify\/Customer\/([0-9]+)$/.exec(
    String(customerId ?? "")
  );

  if (!match) {
    throw new Error(
      "Die Anbieter-ID konnte nicht eindeutig zugeordnet werden."
    );
  }

  const sellerId = `marktblatt-${match[1]}`;

  if (!/^[0-9a-zA-Z.~_-]{1,50}$/.test(sellerId)) {
    throw new Error(
      "Die externe Verkäufer-ID hat ein ungültiges Format."
    );
  }

  return sellerId;
}

function prepareGoogleVariantMetafields(
  product,
  taxonomyAttributes,
  externalSellerId
) {
  const metafields = [
    {
      namespace: "mm-google-shopping",
      key: "custom_label_0",
      type: "single_line_text_field",
      value: externalSellerId,
    },
  ];

  const attributes =
    Array.isArray(taxonomyAttributes)
      ? taxonomyAttributes
      : [];


  /*
   * =======================================================
   * TAXONOMIEWERT SUCHEN
   * =======================================================
   */

  const findAttributeValues = (
    possibleNames
  ) => {
    const normalizedNames =
      possibleNames.map(
        (name) =>
          String(name)
            .trim()
            .toLowerCase()
      );

    const attribute =
      attributes.find(
        (item) =>
          normalizedNames.includes(
            String(
              item?.attributeName || ""
            )
              .trim()
              .toLowerCase()
          )
      );

    if (
      !attribute ||
      !Array.isArray(
        attribute.values
      )
    ) {
      return [];
    }

    return attribute.values
      .map(
        (value) =>
          String(
            value?.name || ""
          ).trim()
      )
      .filter(Boolean);
  };


  /*
   * =======================================================
   * AGE GROUP
   * =======================================================
   *
   * Shopify:
   * Adults
   * Kids
   * Toddlers
   * Infants
   * Newborns
   *
   * Google:
   * adult
   * kids
   * toddler
   * infant
   * newborn
   */

  const taxonomyAgeGroup =
    findAttributeValues([
      "Age group",
      "Age Group",
      "age_group",
    ])[0] || null;

  const rawAgeGroup =
    taxonomyAgeGroup ||
    (
      product?.ageGroup
        ? String(
            product.ageGroup
          ).trim()
        : null
    );

  if (rawAgeGroup) {
    const normalized =
      rawAgeGroup.toLowerCase();

    const ageGroupMap = {
      adult: "adult",
      adults: "adult",

      kid: "kids",
      kids: "kids",
      child: "kids",
      children: "kids",

      toddler: "toddler",
      toddlers: "toddler",

      infant: "infant",
      infants: "infant",

      newborn: "newborn",
      newborns: "newborn",
    };

    const googleAgeGroup =
      ageGroupMap[normalized];

    if (googleAgeGroup) {
      metafields.push({
        namespace:
          "mm-google-shopping",

        key:
          "age_group",

        type:
          "single_line_text_field",

        value:
          googleAgeGroup,
      });
    }
  }


  /*
   * =======================================================
   * GENDER
   * =======================================================
   *
   * Bevorzugt Shopify "Target gender".
   */

  const taxonomyGender =
    findAttributeValues([
      "Target gender",
      "Gender",
      "Target Gender",
    ])[0] || null;

  const rawGender =
    taxonomyGender ||
    (
      product?.gender
        ? String(
            product.gender
          ).trim()
        : null
    );

  if (rawGender) {
    const normalized =
      rawGender.toLowerCase();

    const genderMap = {
      female: "female",
      women: "female",
      woman: "female",
      damen: "female",

      male: "male",
      men: "male",
      man: "male",
      herren: "male",

      unisex: "unisex",
    };

    const googleGender =
      genderMap[normalized];

    if (googleGender) {
      metafields.push({
        namespace:
          "mm-google-shopping",

        key:
          "gender",

        type:
          "single_line_text_field",

        value:
          googleGender,
      });
    }
  }


  /*
   * =======================================================
   * CONDITION
   * =======================================================
   *
   * Nur einen Zustand übertragen, wenn wir ihn tatsächlich
   * kennen. Noch KEIN pauschaler "new"-Fallback.
   */

  const rawCondition =
    product?.condition
      ? String(
          product.condition
        )
          .trim()
          .toLowerCase()
      : null;

  const conditionMap = {
    new: "new",
    neu: "new",

    used: "used",
    gebraucht: "used",

    refurbished:
      "refurbished",

    generalüberholt:
      "refurbished",

    generalueberholt:
      "refurbished",
  };

  /*
   * Standardmäßig gehen Marktblatt-Produkte
   * von Neuware aus.
   *
   * Wurde beim Scrapen / durch die vorhandenen
   * Produktdaten ein anderer gültiger Zustand erkannt,
   * hat dieser Vorrang.
   */

  const googleCondition =
    (
      rawCondition &&
      conditionMap[
        rawCondition
      ]
    )
      ? conditionMap[
          rawCondition
        ]
      : "new";


  metafields.push({
    namespace:
      "mm-google-shopping",

    key:
      "condition",

    type:
      "single_line_text_field",

    value:
      googleCondition,
  });


  /*
   * =======================================================
   * MPN
   * =======================================================
   *
   * Eine MPN darf niemals erfunden werden.
   */

  const mpn =
    product?.mpn
      ? String(
          product.mpn
        ).trim()
      : null;

  if (mpn) {
    metafields.push({
      namespace:
        "mm-google-shopping",

      key:
        "mpn",

      type:
        "single_line_text_field",

      value:
        mpn,
    });
  }


  console.log(
    "GOOGLE VARIANT METAFIELDS PREPARED:",
    metafields
  );


  return metafields;
}

/*
 * =========================================================
 * API ACTION
 * =========================================================
 */

export const action = async ({ request }) => {
let createdShopifyProductId = null;
  let cors = (response) => response;

  try {
    /*
     * =====================================================
     * 1. SHOPIFY-KUNDEN AUTHENTIFIZIEREN
     * =====================================================
     */

    const authentication =
      await authenticate.public.customerAccount(
        request
      );

    cors = authentication.cors;

    const sessionToken =
      authentication.sessionToken;

    const customerId =
      sessionToken?.sub ?? null;

    if (!customerId) {
      return cors(
        Response.json(
          {
            success: false,
            error:
              "Kunden-ID konnte nicht ermittelt werden.",
          },
          {
            status: 401,
          }
        )
      );
    }


    /*
     * =====================================================
     * 2. NUR PRODUKT-ID AUS REQUEST ÃƒÅ“BERNEHMEN
     * =====================================================
     *
     * Produktdaten wie Preis, URL oder Anbieter werden
     * NICHT aus dem Browser ÃƒÂ¼bernommen.
     */

    const body =
      await request.json();

    const productId =
      body?.productId;

    if (!productId) {
      return cors(
        Response.json(
          {
            success: false,
            error:
              "Produkt-ID fehlt.",
          },
          {
            status: 400,
          }
        )
      );
    }


    /*
     * =====================================================
     * 3. PRODUKT AUS POSTGRESQL LADEN
     * =====================================================
     *
     * Gleichzeitig wird geprÃƒÂ¼ft, ob das Produkt wirklich
     * dem angemeldeten Anbieter gehÃƒÂ¶rt.
     */

    const product =
      await db.marketplaceProduct.findFirst({
        where: {
          id:
            String(productId),

          customerId,

          status: {
            not: "deleted",
          },
        },
      });

    if (!product) {
      return cors(
        Response.json(
          {
            success: false,
            error:
              "Produkt wurde nicht gefunden oder gehört nicht zu diesem Anbieter.",
          },
          {
            status: 404,
          }
        )
      );
    }


    /*
     * =====================================================
     * 4. DOPPELTE VERÃƒâ€“FFENTLICHUNG VERHINDERN
     * =====================================================
     */

    if (product.shopifyProductId) {
      return cors(
        Response.json(
          {
            success: false,

            error:
              "Dieses Produkt wurde bereits an Marktblatt übertragen.",

            product: {
              id:
                product.id,

              shopifyProductId:
                product.shopifyProductId,

              shopifyVariantId:
                product.shopifyVariantId,

              shopifyHandle:
                product.shopifyHandle,
            },
          },
          {
            status: 409,
          }
        )
      );
    }


    /*
     * =====================================================
     * 5. AKTIVES PAKET PRÃƒÅ“FEN
     * =====================================================
     */

    const subscription =
      await db.subscription.findUnique({
        where: {
          customerId,
        },
      });

    if (!subscription) {
      return cors(
        Response.json(
          {
            success: false,
            error:
              "Für diesen Anbieter wurde kein Marktblatt-Paket gefunden.",
          },
          {
            status: 403,
          }
        )
      );
    }

    if (subscription.status !== "active") {
      return cors(
        Response.json(
          {
            success: false,
            error:
              "Das Marktblatt-Paket ist nicht aktiv.",
          },
          {
            status: 403,
          }
        )
      );
    }


    /*
     * =====================================================
     * 6. MARKTBLATT-SHOP FESTLEGEN
     * =====================================================
     *
     * Die Domain kommt ausschlieÃƒÅ¸lich aus der
     * serverseitigen Umgebungsvariable.
     */

    const marktblattShop =
      process.env.MARKTBLATT_SHOP;

    if (!marktblattShop) {
      throw new Error(
        "MARKTBLATT_SHOP ist auf dem Server nicht konfiguriert."
      );
    }

    if (
      !marktblattShop.endsWith(
        ".myshopify.com"
      )
    ) {
      throw new Error(
        "MARKTBLATT_SHOP enthält keine gültige Shopify-Shop-Domain."
      );
    }


    /*
     * =====================================================
     * 7. ADMIN-API FÃƒÅ“R MARKTBLATT.ONLINE LADEN
     * =====================================================
     *
     * DafÃƒÂ¼r wird die bereits gespeicherte Offline-Session
     * des Marktblatt-Shops verwendet.
     */

    const { admin } =
      await unauthenticated.admin(
        marktblattShop
      );


    /*
     * =====================================================
     * 8. PRODUKTDATEN VORBEREITEN
     * =====================================================
     */

    const title =
      String(product.title).trim();

    if (!title) {
      return cors(
        Response.json(
          {
            success: false,
            error:
              "Produkttitel fehlt.",
          },
          {
            status: 400,
          }
        )
      );
    }

    const description =
      product.description
        ? String(
            product.description
          ).trim()
        : "";

    const descriptionHtml =
      product.descriptionHtml
        ? String(
            product.descriptionHtml
          ).trim()
        : "";
    const vendor =
      String(
        product.vendor ||
        product.brand ||
        "Marktblatt Anbieter"
      ).trim();

    const price =
      normalizePrice(
        product.price
      );

const compareAtPrice =
  subscription.compareAtPricesEnabled
    ? normalizePrice(
        product.compareAtPrice
      )
    : null;

const validCompareAtPrice =
  compareAtPrice !== null &&
  price !== null &&
  Number(compareAtPrice) >
    Number(price)
    ? compareAtPrice
    : null;

/*
 * =====================================================
 * ZUSÃƒâ€žTZLICHE SHOPIFY-PRODUKTDATEN
 * =====================================================
 */

const sku =
  product.sku
    ? String(product.sku).trim()
    : null;

const barcode =
  product.gtin
    ? String(product.gtin).trim()
    : null;

const productType =
  product.productType
    ? String(product.productType).trim()
    : product.category
      ? String(product.category).trim()
      : null;

/*
 * Shopify Standard Product Taxonomy
 *
 * Die ID wurde bereits beim Scrapen ermittelt und
 * serverseitig in PostgreSQL gespeichert.
 */

const shopifyTaxonomyId =
  product.shopifyTaxonomyId
    ? String(
        product.shopifyTaxonomyId
      ).trim()
    : null;

/*
 * =========================================================
 * ANBIETERPROFIL LADEN
 * =========================================================
 *
 * Anbieterbezogene Daten werden beim VerÃƒÂ¶ffentlichen
 * automatisch auf das Shopify-Produkt ÃƒÂ¼bertragen.
 */

const vendorProfile =
  await db.vendorProfile.findUnique({
    where: {
      customerId,
    },
  });

/*
 * =========================================================
 * ANBIETER-VERIFIZIERUNG PRÜFEN
 * =========================================================
 *
 * Nur verifizierte Anbieter dürfen Produkte veröffentlichen.
 * Das Vorbereiten und Speichern bleibt weiterhin erlaubt.
 */

if (vendorProfile?.verificationStatus !== "verified") {
  return cors(
    Response.json(
      {
        success: false,
        error:
          "Dein Anbieterprofil ist noch nicht verifiziert. " +
          "Bitte schließe die Anbieter-Verifizierung ab, " +
          "bevor du Produkte veröffentlichst.",
      },
      {
        status: 403,
      }
    )
  );
}

const externalSellerId = buildExternalSellerId(customerId);

const marketplaceProductTags =
  buildMarketplaceProductTags({
    vendorProfile,
    categoryId: product.marktblattCategoryId,
  });

const vendorBackgroundImageId =
  vendorProfile?.backgroundImageId
    ? String(
        vendorProfile.backgroundImageId
      ).trim()
    : null;

const shopifyTaxonomyAttributes =
  parseShopifyTaxonomyAttributes(
    product.shopifyTaxonomyAttributes
  );

const shopifyTaxonomyMetafields =
  await prepareShopifyTaxonomyMetafields(
    admin,
    shopifyTaxonomyId,
    shopifyTaxonomyAttributes
  );

console.log(
  "SHOPIFY TAXONOMY METAFIELDS:",
  shopifyTaxonomyMetafields
);

const metaTitle =
  product.metaTitle
    ? String(product.metaTitle).trim()
    : null;

const metaDescription =
  product.metaDescription
    ? String(product.metaDescription).trim()
    : null;

    const currency =
      product.currency
        ? String(
            product.currency
          )
            .trim()
            .toUpperCase()
        : "EUR";


    /*
     * ORIGINAL-URL PRÃƒÅ“FEN
     */

    let sourceUrl;

    try {
      const parsed =
        new URL(
          product.sourceUrl
        );

      if (
        !["http:", "https:"].includes(
          parsed.protocol
        )
      ) {
        throw new Error();
      }

      sourceUrl =
        parsed.href;
    } catch {
      return cors(
        Response.json(
          {
            success: false,
            error:
              "Die gespeicherte Original-Produkt-URL ist ungültig.",
          },
          {
            status: 400,
          }
        )
      );
    }

    const media =
      prepareMedia(product);

/*
 * =========================================================
 * PRODUKTOPTIONEN UND VARIANTEN VORBEREITEN
 * =========================================================
 */

const productOptions =
  Array.isArray(product.options)
    ? product.options
    : [];

const productVariants =
  Array.isArray(product.variants)
    ? product.variants
    : [];

const hasMultipleVariants =
  productOptions.length > 0 &&
  productVariants.length > 0 &&
  productVariants.every(
    (variant) =>
      variant &&
      typeof variant.options === "object" &&
      variant.options !== null &&
      productOptions.every(
        (option) =>
          String(
            variant.options[option.name] ?? ""
          ).trim() !== ""
      )
  );

console.log(
  "MARKTBLATT VARIANTEN VORBEREITET:",
  {
    productId: product.id,
    hasMultipleVariants,
    options: productOptions,
    variantCount: productVariants.length,
  }
);

/*
 * =========================================================
 * MARKTBLATT KATEGORIE-TAGS
 * =========================================================
 *
 * Die Tags werden beim Veröffentlichen ausschließlich
 * aus den in PostgreSQL gespeicherten Kategorie-IDs
 * erzeugt.
 *
 * Dadurch werden keine vom Browser gelieferten Tags
 * übernommen.
 */

let marktblattTags = [];

try {
  const {
    findMarktblattCategory,
    findMarktblattSubcategory,
    buildMarktblattCategoryTags,
  } = await import(
    "../marktblatt-taxonomy.server"
  );

  const marktblattCategoryId =
    product.marktblattCategoryId
      ? String(
          product.marktblattCategoryId
        ).trim()
      : null;

  const marktblattSubcategoryId =
    product.marktblattSubcategoryId
      ? String(
          product.marktblattSubcategoryId
        ).trim()
      : null;


  /*
   * Hauptkategorie validieren.
   */

  const marktblattCategory =
    marktblattCategoryId
      ? findMarktblattCategory(
          marktblattCategoryId
        )
      : null;


  /*
   * Unterkategorie validieren.
   *
   * Sie muss ausdrücklich zur gespeicherten
   * Hauptkategorie gehören.
   */

  const marktblattSubcategory =
    marktblattCategoryId &&
    marktblattSubcategoryId
      ? findMarktblattSubcategory(
          marktblattCategoryId,
          marktblattSubcategoryId
        )
      : null;


  if (
    marktblattCategory &&
    marktblattCategory.secondary !== true &&
    marktblattSubcategory
  ) {
    marktblattTags =
      buildMarktblattCategoryTags(
        marktblattCategoryId,
        marktblattSubcategoryId
      );
  }


  console.log(
    "MARKTBLATT PRODUCT TAGS:",
    {
      productId:
        product.id,

      categoryId:
        marktblattCategoryId,

      subcategoryId:
        marktblattSubcategoryId,

      tags:
        marktblattTags,
    }
  );

} catch (error) {
  /*
   * Ein Fehler bei den Marktblatt-Tags soll die
   * Veröffentlichung nicht verhindern.
   */

  console.error(
    "MARKTBLATT PRODUCT TAG ERROR:",
    error
  );

  marktblattTags = [];
}

    /*
     * =====================================================
     * 9. SHOPIFY-PRODUKT ALS ENTWURF ANLEGEN
     * =====================================================
     */

    const createResponse =
      await admin.graphql(
        `#graphql
          mutation CreateMarketplaceProduct(
            $product: ProductCreateInput!
            $media: [CreateMediaInput!]
          ) {
            productCreate(
              product: $product
              media: $media
            ) {
              product {
                id
                title
                handle
                status
                vendor

                variants(first: 1) {
                  nodes {
                    id
                    price
                  }
                }

media(first: 250) {
  nodes {
    id
    alt
    mediaContentType

    ... on MediaImage {
      image {
        url
      }
    }

    preview {
      status
    }
  }
}
              }

              userErrors {
                field
                message
              }
            }
          }
        `,
        {
          variables: {
            product: {
              title,

              descriptionHtml: descriptionHtml
                ? sanitizeHtml(descriptionHtml, {
                    allowedTags: [
                      "p",
                      "br",
                      "strong",
                      "b",
                      "em",
                      "i",
                      "u",
                      "h2",
                      "h3",
                      "h4",
                      "ul",
                      "ol",
                      "li",
                      "blockquote"
                    ],
                    allowedAttributes: {},
                    disallowedTagsMode: "discard"
                  })
                : description
                  ? `<p>${escapeHtml(description)}</p>`
                  : "",

              vendor,

/*
 * =========================================================
 * DYNAMISCHE SHOPIFY-PRODUKTOPTIONEN
 * =========================================================
 *
 * Unterstützt beliebige Eigenschaften wie:
 * Farbe, Größe, Material, Länge usw.
 */

...(hasMultipleVariants
  ? {
      productOptions:
        productOptions.map((option) => ({
          name: String(option.name),

          values: option.values.map((value) => ({
            name: String(value),
          })),
        })),
    }
  : {}),

/*
 * Produkttyp
 */

...(productType
  ? {
      productType,
    }
  : {}),

/*
 * Shopify Produktkategorie
 */

...(shopifyTaxonomyId
  ? {
      category:
        shopifyTaxonomyId,
    }
  : {}),

/*
 * SEO-DATEN
 */

...(
  metaTitle ||
  metaDescription
    ? {
        seo: {
          ...(metaTitle
            ? {
                title:
                  metaTitle,
              }
            : {}),

          ...(metaDescription
            ? {
                description:
                  metaDescription,
              }
            : {}),
        },
      }
    : {}
),

/*
 * Anbieterprodukte werden beim Übertragen direkt
 * als aktives Shopify-Produkt angelegt.
 *
 * Die Veröffentlichung auf den gewünschten
 * Vertriebskanälen erfolgt anschließend separat.
 */
status:
  "DRAFT",

/*
 * Marktblatt Kategorie-Tags
 *
 * Diese Tags steuern später die automatischen
 * Shopify-Kollektionen.
 */

tags: [...new Set([
  ...marktblattTags,
  ...marketplaceProductTags,
])],

              metafields: [
...shopifyTaxonomyMetafields,

/*
 * Hintergrundbild fÃƒÂ¼r "ÃƒÅ“ber den Anbieter".
 *
 * Das Bild liegt bereits in Shopify Files.
 * Deshalb wird hier nur die MediaImage-GID
 * als file_reference gespeichert.
 */
...(vendorBackgroundImageId
  ? [
      {
        namespace:
          "custom",

        key:
          "hintergrundbild_fur_uber_den_anbieter",

        type:
          "file_reference",

        value:
          vendorBackgroundImageId,
      },
    ]
  : []),

/*
 * =========================================================
 * ANBIETERINFORMATIONEN
 * =========================================================
 */

/*
 * Informationen ÃƒÂ¼ber den Anbieter
 */
/*
 * Firmenlogo Querformat (2:1)
 */
...(vendorProfile?.companyLogoWideId
  ? [{
      namespace: "custom",
      key: "firmenlogo_im_querformat_2_1",
      type: "file_reference",
      value: String(vendorProfile.companyLogoWideId).trim(),
    }]
  : []),

/*
 * Firmenlogo Quadrat (1:1)
 */
...(vendorProfile?.companyLogoSquareId
  ? [{
      namespace: "custom",
      key: "firmenlogo_im_quadrat_1_1",
      type: "file_reference",
      value: String(vendorProfile.companyLogoSquareId).trim(),
    }]
  : []),

/*
 * Versandland
 */
...(vendorProfile?.shippingOrigin?.trim()
  ? [{
      namespace: "custom",
      key: "versandland",
      type: "single_line_text_field",
      value: getShippingOriginLabel(vendorProfile.shippingOrigin),
    }]
  : []),

...(vendorProfile?.companyDescription
  ? [
      {
        namespace: "custom",
        key: "informationen_uber_anbieter",
        type: "multi_line_text_field",
        value: String(
          vendorProfile.companyDescription
        ),
      },
    ]
  : []),

/*
 * Rabattcode
 */
...(vendorProfile?.discountCode
  ? [
      {
        namespace: "custom",
        key: "rabattcode",
        type: "single_line_text_field",
        value: String(
          vendorProfile.discountCode
        ),
      },
    ]
  : []),

/*
 * Rabatt in %
 */
...(vendorProfile?.discountPercent != null
  ? [
      {
        namespace: "custom",
        key: "rabatt_in",
        type: "number_integer",
        value: String(
          vendorProfile.discountPercent
        ),
      },
    ]
  : []),

/*
 * Mindestbestellwert Rabattcode
 */
...(vendorProfile?.discountMinimumOrderValue
  ? [
      {
        namespace: "custom",
        key: "mindestbestellwert_rabattcode",
        type: "single_line_text_field",
        value: String(
          vendorProfile.discountMinimumOrderValue
        ),
      },
    ]
  : []),

/*
 * =========================================================
 * ANBIETER-LINKS
 * =========================================================
 *
 * Shopify-Metafelder vom Typ "link" erwarten einen
 * JSON-Wert aus URL und Beschriftung.
 */


/*
 * Link zur Homepage
 */

...(vendorProfile?.homepageUrl
  ? [
      {
        namespace: "custom",
        key: "link_zur_homepage",
        type: "link",

        value: JSON.stringify({
          url: String(
            vendorProfile.homepageUrl
          ),
          text: "Homepage",
        }),
      },
    ]
  : []),


/*
 * Link zum Impressum
 */

...(vendorProfile?.imprintUrl
  ? [
      {
        namespace: "custom",
        key: "link_zum_impressum",
        type: "link",

        value: JSON.stringify({
          url: String(
            vendorProfile.imprintUrl
          ),
          text: "Impressum",
        }),
      },
    ]
  : []),


/*
 * Widerruf / RÃ¼ckgabe
 */

...(vendorProfile?.withdrawalUrl
  ? [
      {
        namespace: "custom",
        key: "info_zu_widerruf_ruckgabe",
        type: "link",

        value: JSON.stringify({
          url: String(
            vendorProfile.withdrawalUrl
          ),
          text: "Widerruf / Rückgabe",
        }),
      },
    ]
  : []),


/*
 * Facebook
 */

...(vendorProfile?.facebookUrl
  ? [
      {
        namespace: "custom",
        key: "facebook",
        type: "link",

        value: JSON.stringify({
          url: String(
            vendorProfile.facebookUrl
          ),
          text: "Facebook",
        }),
      },
    ]
  : []),


/*
 * Instagram
 */

...(vendorProfile?.instagramUrl
  ? [
      {
        namespace: "custom",
        key: "instagram_link",
        type: "link",

        value: JSON.stringify({
          url: String(
            vendorProfile.instagramUrl
          ),
          text: "Instagram",
        }),
      },
    ]
  : []),


/*
 * TikTok
 */

...(vendorProfile?.tiktokUrl
  ? [
      {
        namespace: "custom",
        key: "tiktok_link",
        type: "link",

        value: JSON.stringify({
          url: String(
            vendorProfile.tiktokUrl
          ),
          text: "TikTok",
        }),
      },
    ]
  : []),


/*
 * YouTube
 */

...(vendorProfile?.youtubeUrl
  ? [
      {
        namespace: "custom",
        key: "youtube_link",
        type: "link",

        value: JSON.stringify({
          url: String(
            vendorProfile.youtubeUrl
          ),
          text: "YouTube",
        }),
      },
    ]
  : []),

/*
 * =========================================================
 * PRODUKT-LINK / LIEFERZEIT
 * =========================================================
 */

/*
 * Original-Produktseite beim Anbieter
 *
 * Shopify-Metafeld:
 * custom.external_url
 * Typ: URL
 */
{
  namespace: "custom",
  key: "external_url",
  type: "url",
  value: sourceUrl,
},

/*
 * Allgemeine Lieferzeit des Anbieters
 *
 * Shopify-Metafeld:
 * custom.info_zur_lieferzeit
 * Typ: Mehrzeiliger Text
 */
...(vendorProfile?.deliveryTimeInfo
  ? [
      {
        namespace: "custom",
        key: "info_zur_lieferzeit",
        type: "multi_line_text_field",
        value: String(
          vendorProfile.deliveryTimeInfo
        ),
      },
    ]
  : []),
                {
                  namespace:
                    "marktblatt",

                  key:
                    "external_url",

                  type:
                    "url",

                  value:
                    sourceUrl,
                },

                {
                  namespace:
                    "marktblatt",

                  key:
                    "external_vendor",

                  type:
                    "single_line_text_field",

                  value:
                    vendor,
                },

                {
                  namespace:
                    "marktblatt",

                  key:
                    "external_product",

                  type:
                    "boolean",

                  value:
                    "true",
                },

                /*
                 * Interne Zuordnung zum Anbieter.
                 */
                {
                  namespace:
                    "marktblatt",

                  key:
                    "marketplace_customer_id",

                  type:
                    "single_line_text_field",

                  value:
                    String(customerId),
                },

                /*
                 * Interne Marktblatt-Produkt-ID.
                 */
                {
                  namespace:
                    "marktblatt",

                  key:
                    "marketplace_product_id",

                  type:
                    "single_line_text_field",

                  value:
                    String(product.id),
                },
              ],
            },

            media,
          },
        }
      );

    const createResult =
      await createResponse.json();


    /*
     * =====================================================
     * 10. GRAPHQL-FEHLER PRÃƒÅ“FEN
     * =====================================================
     */

    if (
      createResult?.errors?.length
    ) {
      console.error(
        "SHOPIFY GRAPHQL ERRORS:",
        createResult.errors
      );

      throw new Error(
        createResult.errors
          .map(
            (error) =>
              error.message
          )
          .join(", ")
      );
    }

    const createErrors =
      createResult?.data
        ?.productCreate
        ?.userErrors || [];

    if (
      createErrors.length > 0
    ) {
      console.error(
        "SHOPIFY PRODUCT CREATE ERRORS:",
        createErrors
      );

      return cors(
        Response.json(
          {
            success: false,

            error:
              createErrors
                .map(
                  (item) =>
                    item.message
                )
                .join(", "),
          },
          {
            status: 400,
          }
        )
      );
    }

    const createdProduct =
      createResult?.data
        ?.productCreate
        ?.product;

    if (!createdProduct) {
      throw new Error(
        "Shopify hat kein Produkt zurückgegeben."
      );
    }

const shopifyProductId =
  createdProduct.id;
createdShopifyProductId = shopifyProductId;

/*
 * =====================================================
 * SHOPIFY-PRODUKT-ID FRÜHZEITIG SICHERN
 * =====================================================
 *
 * Das Shopify-Produkt wurde erstellt, befindet
 * sich aber noch im Status DRAFT.
 *
 * Die ID wird sofort gespeichert, damit bei einem
 * späteren Fehler kein zweites Produkt angelegt wird.
 */

await db.marketplaceProduct.update({
  where: {
    id: product.id,
  },

  data: {
    shopifyProductId,
    shopifyHandle:
      createdProduct.handle || null,
    status: "draft",
  },
});

let firstVariant =
  createdProduct
    ?.variants
    ?.nodes?.[0];

let createdShopifyVariants = [];

if (hasMultipleVariants) {
  const variantInputs = productVariants.map(
    (variant) => ({
      optionValues: productOptions.map(
        (option) => ({
          optionName: String(option.name),
          name: String(
            variant.options[option.name]
          ),
        })
      ),

      ...(variant.price != null &&
      String(variant.price).trim() !== ""
        ? { price: String(variant.price) }
        : {}),

inventoryItem: {
  tracked: false,
  ...(variant.sku
    ? { sku: String(variant.sku) }
    : {}),
},
    })
  );

  const bulkResponse = await admin.graphql(
    `#graphql
      mutation CreateMarketplaceVariants(
        $productId: ID!
        $variants: [ProductVariantsBulkInput!]!
      ) {
        productVariantsBulkCreate(
          productId: $productId
          variants: $variants
          strategy: REMOVE_STANDALONE_VARIANT
        ) {
          productVariants {
            id
            price
            selectedOptions {
              name
              value
            }
          }
          userErrors {
            field
            message
          }
        }
      }
    `,
    {
      variables: {
        productId: shopifyProductId,
        variants: variantInputs,
      },
    }
  );

  const bulkResult =
    await bulkResponse.json();

  if (bulkResult?.errors?.length) {
    throw new Error(
      bulkResult.errors
        .map((error) => error.message)
        .join(", ")
    );
  }

  const bulkErrors =
    bulkResult?.data
      ?.productVariantsBulkCreate
      ?.userErrors || [];

  if (bulkErrors.length > 0) {
    throw new Error(
      bulkErrors
        .map((error) => error.message)
        .join(", ")
    );
  }

  createdShopifyVariants =
    bulkResult?.data
      ?.productVariantsBulkCreate
      ?.productVariants || [];

  if (
    createdShopifyVariants.length !==
    productVariants.length
  ) {
    throw new Error(
      "Shopify hat nicht alle Produktvarianten erstellt."
    );
  }

  firstVariant =
    createdShopifyVariants[0] || null;
}

/*
 * =====================================================
 * VARIANTENBILDER VORBEREITEN
 * =====================================================
 */

if (hasMultipleVariants) {
  const normalizeImageUrl = (value) => {
    try {
      const url = new URL(String(value));
      return ["http:", "https:"].includes(url.protocol)
        ? url.href
        : null;
    } catch {
      return null;
    }
  };

  const mediaBySourceUrl = new Map();

  media.forEach((item, index) => {
    const url = normalizeImageUrl(item.originalSource);

    if (url) {
      mediaBySourceUrl.set(url, `Marktblatt-Bild-${index + 1}`);
    }
  });

  const shopifyMediaByAlt = new Map(
    (createdProduct.media?.nodes || [])
      .filter((item) => item.id && item.alt)
      .map((item) => [item.alt, item.id])
  );

  const shopifyVariantByOptions = new Map(
    createdShopifyVariants.map((variant) => [
      JSON.stringify(
        productOptions.map((option) =>
          String(
            variant.selectedOptions?.find(
              (selected) => selected.name === option.name
            )?.value ?? ""
          )
        )
      ),
      variant.id,
    ])
  );

  const variantMediaInputs = [];

  for (const variant of productVariants) {
    if (!variant.image) continue;

    const imageUrl = normalizeImageUrl(variant.image);
    const imageAlt = mediaBySourceUrl.get(imageUrl);
    const mediaId = shopifyMediaByAlt.get(imageAlt);

    const optionKey = JSON.stringify(
      productOptions.map((option) =>
        String(variant.options?.[option.name] ?? "")
      )
    );

    const variantId = shopifyVariantByOptions.get(optionKey);

    if (!mediaId || !variantId) {
      throw new Error(
        `Variantenbild konnte nicht zugeordnet werden: ${
          variant.title || variant.sku || optionKey
        }`
      );
    }

    variantMediaInputs.push({
      variantId,
      mediaIds: [mediaId],
    });
  }

  console.log(
    "MARKTBLATT VARIANTENBILDER VORBEREITET:",
    variantMediaInputs
  );

/*
 * =====================================================
 * VARIANTENBILDER MIT SHOPIFY VERKNÜPFEN
 * =====================================================
 */

if (variantMediaInputs.length > 0) {
  /*
   * Warten, bis Shopify alle Variantenbilder
   * vollständig verarbeitet hat.
   */

  const requiredMediaIds = new Set(
    variantMediaInputs.flatMap(
      (item) => item.mediaIds
    )
  );

  let allMediaReady = false;

  for (let attempt = 1; attempt <= 15; attempt++) {
    const mediaStatusResponse = await admin.graphql(
      `#graphql
        query CheckMarketplaceMediaStatus($productId: ID!) {
          product(id: $productId) {
            media(first: 250) {
              nodes {
                id
                status
              }
            }
          }
        }
      `,
      {
        variables: {
          productId: shopifyProductId,
        },
      }
    );

    const mediaStatusResult =
      await mediaStatusResponse.json();

    if (mediaStatusResult.errors?.length) {
      throw new Error(
        mediaStatusResult.errors
          .map((error) => error.message)
          .join(", ")
      );
    }

    if (!mediaStatusResult.data?.product) {
      throw new Error(
        "Shopify-Produkt bei der Bildprüfung nicht gefunden."
      );
    }

    const mediaStatuses = new Map(
      (mediaStatusResult.data.product.media?.nodes || [])
        .map((item) => [item.id, item.status])
    );

    allMediaReady = [...requiredMediaIds].every(
      (id) => mediaStatuses.get(id) === "READY"
    );

    console.log(
      `MARKTBLATT BILDSTATUS VERSUCH ${attempt}:`,
      [...requiredMediaIds].map((id) => ({
        id,
        status: mediaStatuses.get(id) || "NICHT GEFUNDEN",
      }))
    );

    if (allMediaReady) {
      break;
    }

    const failedMedia = [...requiredMediaIds].filter(
      (id) => mediaStatuses.get(id) === "FAILED"
    );

    if (failedMedia.length > 0) {
      throw new Error(
        "Shopify konnte mindestens ein Variantenbild nicht verarbeiten."
      );
    }

    if (attempt < 15) {
      await new Promise((resolve) =>
        setTimeout(resolve, 2000)
      );
    }
  }

  if (!allMediaReady) {
    throw new Error(
      "Die Variantenbilder sind nach 30 Sekunden noch nicht bereit. Der Shopify-Entwurf bleibt zur Prüfung erhalten."
    );
  }
  const appendMediaResponse =
    await admin.graphql(
      `#graphql
        mutation AppendMarketplaceVariantMedia(
          $productId: ID!
          $variantMedia: [ProductVariantAppendMediaInput!]!
        ) {
          productVariantAppendMedia(
            productId: $productId
            variantMedia: $variantMedia
          ) {
            productVariants {
              id
            }
            userErrors {
              field
              message
            }
          }
        }
      `,
      {
        variables: {
          productId: shopifyProductId,
          variantMedia: variantMediaInputs,
        },
      }
    );

  const appendMediaResult =
    await appendMediaResponse.json();

  if (appendMediaResult?.errors?.length) {
    throw new Error(
      appendMediaResult.errors
        .map((error) => error.message)
        .join(", ")
    );
  }

  const appendMediaPayload =
    appendMediaResult?.data
      ?.productVariantAppendMedia;

  if (!appendMediaPayload) {
    throw new Error(
      "Shopify hat keine Antwort zur Variantenbild-Verknüpfung geliefert."
    );
  }

  const appendMediaErrors =
    appendMediaPayload.userErrors || [];

  if (appendMediaErrors.length > 0) {
    throw new Error(
      appendMediaErrors
        .map((error) => error.message)
        .join(", ")
    );
  }

  console.log(
    "MARKTBLATT VARIANTENBILDER VERKNÜPFT:",
    variantMediaInputs.length
  );
}

}

    /*
     * =====================================================
     * 11. PREIS DER STANDARDVARIANTE SETZEN
     * =====================================================
     */

    let finalPrice =
      firstVariant?.price ||
      null;

if (
  !hasMultipleVariants &&
  firstVariant?.id &&
  (
    price !== null ||
    sku !== null ||
    barcode !== null
  )
) {
      const variantResponse =
        await admin.graphql(
          `#graphql
            mutation UpdateMarketplaceVariant(
              $productId: ID!
              $variants: [ProductVariantsBulkInput!]!
            ) {
              productVariantsBulkUpdate(
                productId: $productId
                variants: $variants
              ) {
productVariants {
  id
  price
  compareAtPrice
  barcode
}

                userErrors {
                  field
                  message
                }
              }
            }
          `,
          {
            variables: {
              productId:
                shopifyProductId,

variants: [
  {
    id:
      firstVariant.id,

    ...(price !== null
      ? {
          price,
        }
      : {}),

    compareAtPrice:
      validCompareAtPrice,

inventoryItem: {
  tracked: false,
  ...(sku !== null ? { sku } : {}),
},

    ...(barcode !== null
      ? {
          barcode,
        }
      : {}),
  },
],
            },
          }
        );

      const variantResult =
        await variantResponse.json();

      if (
        variantResult?.errors?.length
      ) {
        console.error(
          "SHOPIFY VARIANT GRAPHQL ERRORS:",
          variantResult.errors
        );

        throw new Error(
          variantResult.errors
            .map(
              (error) =>
                error.message
            )
            .join(", ")
        );
      }

      const variantErrors =
        variantResult?.data
          ?.productVariantsBulkUpdate
          ?.userErrors || [];

      if (
        variantErrors.length > 0
      ) {
        console.error(
          "SHOPIFY PRICE ERRORS:",
          variantErrors
        );

        throw new Error(
          variantErrors
            .map(
              (item) =>
                item.message
            )
            .join(", ")
        );
      }

      finalPrice =
        variantResult?.data
          ?.productVariantsBulkUpdate
          ?.productVariants?.[0]
          ?.price ||
        price;
    }

    /*
     * =====================================================
     * 11B. GOOGLE-VARIANTENMETAFELDER SETZEN
     * =====================================================
     *
     * Die Google-relevanten Daten werden auf der
     * Shopify-Standardvariante gespeichert.
     *
     * Age Group und Gender stammen bevorzugt aus den
     * bereits erkannten Shopify-Taxonomieattributen.
     *
     * Condition verwendet den erkannten Zustand oder
     * standardmäßig "new".
     *
     * MPN wird ausschließlich gesetzt, wenn tatsächlich
     * eine MPN vorhanden ist.
     */

const googleTargetVariants =
  hasMultipleVariants
    ? createdShopifyVariants
    : firstVariant?.id
      ? [firstVariant]
      : [];

if (googleTargetVariants.length === 0) {
  throw new Error(
    "Die Verkäufer-ID konnte keiner Produktvariante zugeordnet werden."
  );
}

if (googleTargetVariants.length > 0) {
  const googleVariantMetafields =
    prepareGoogleVariantMetafields(
      product,
      shopifyTaxonomyAttributes,
      externalSellerId
    );


      if (
        googleVariantMetafields.length > 0
      ) {
const googleMetafieldInputs =
  googleTargetVariants.flatMap(
    (variant) =>
      googleVariantMetafields.map(
        (metafield) => ({
          ownerId: variant.id,
          namespace: metafield.namespace,
          key: metafield.key,
          type: metafield.type,
          value: metafield.value,
        })
      )
  );


        console.log(
          "GOOGLE VARIANT METAFIELDS SET:",
          {
variantIds:
  googleTargetVariants.map(
    (variant) => variant.id
  ),

            metafields:
              googleMetafieldInputs,
          }
        );


/*
 * Google-Metafelder in Gruppen speichern.
 * Shopify erlaubt maximal 25 pro Aufruf.
 */

for (
  let offset = 0;
  offset < googleMetafieldInputs.length;
  offset += 25
) {
  const metafieldBatch =
    googleMetafieldInputs.slice(
      offset,
      offset + 25
    );

  const googleMetafieldsResponse =
    await admin.graphql(
      `#graphql
        mutation SetGoogleVariantMetafields(
          $metafields: [MetafieldsSetInput!]!
        ) {
          metafieldsSet(
            metafields: $metafields
          ) {
            metafields {
              id
              namespace
              key
              value
            }

            userErrors {
              field
              message
              code
            }
          }
        }
      `,
      {
        variables: {
          metafields: metafieldBatch,
        },
      }
    );

  const googleMetafieldsResult =
    await googleMetafieldsResponse.json();

  if (googleMetafieldsResult?.errors?.length) {
    throw new Error(
      googleMetafieldsResult.errors
        .map((error) => error.message)
        .join(", ")
    );
  }

  const metafieldsPayload =
    googleMetafieldsResult?.data
      ?.metafieldsSet;

  if (!metafieldsPayload) {
    throw new Error(
      "Shopify hat keine Antwort zur Speicherung der Google-Metafelder geliefert."
    );
  }

  const googleMetafieldErrors =
    metafieldsPayload.userErrors || [];

  if (googleMetafieldErrors.length > 0) {
    throw new Error(
      googleMetafieldErrors
        .map((error) => error.message)
        .join(", ")
    );
  }

  console.log(
    "GOOGLE VARIANT METAFIELDS SAVED:",
    {
      batch:
        Math.floor(offset / 25) + 1,
      count: metafieldBatch.length,
      saved:
        metafieldsPayload.metafields?.length || 0,
    }
  );
}
      }
    }

/*
 * =====================================================
 * SHOPIFY-PRODUKT AKTIVIEREN
 * =====================================================
 */

const activateResponse = await admin.graphql(
  `#graphql
    mutation ActivateMarketplaceProduct(
      $product: ProductUpdateInput!
    ) {
      productUpdate(product: $product) {
        product {
          id
          status
        }
        userErrors {
          field
          message
        }
      }
    }
  `,
  {
    variables: {
      product: {
        id: shopifyProductId,
        status: "ACTIVE",
      },
    },
  }
);

const activateResult =
  await activateResponse.json();

if (activateResult?.errors?.length) {
  throw new Error(
    activateResult.errors
      .map((error) => error.message)
      .join(", ")
  );
}

const activateErrors =
  activateResult?.data
    ?.productUpdate
    ?.userErrors || [];

if (activateErrors.length > 0) {
  throw new Error(
    activateErrors
      .map((error) => error.message)
      .join(", ")
  );
}

if (
  activateResult?.data
    ?.productUpdate
    ?.product
    ?.status !== "ACTIVE"
) {
  throw new Error(
    "Shopify konnte das Produkt nicht aktivieren."
  );
}

console.log(
  "MARKTBLATT PRODUKT AKTIVIERT:",
  shopifyProductId
);

    /*
     * =====================================================
     * 12. VERTRIEBSKANÄLE LADEN
     * =====================================================
     *
     * Das neu übertragene Produkt wird automatisch auf den
     * gewünschten Marktblatt-Vertriebskanälen veröffentlicht.
     *
     * Point of Sale und Shop werden ausdrücklich NICHT
     * automatisch verwendet.
     */

    const publicationsResponse =
      await admin.graphql(
        `#graphql
          query MarktblattPublications {
            publications(first: 100) {
              nodes {
                id
                name
              }
            }
          }
        `
      );

    const publicationsData =
      await publicationsResponse.json();

    if (
      publicationsData?.errors?.length
    ) {
      throw new Error(
        publicationsData.errors
          .map(
            (error) =>
              error.message
          )
          .join(" ")
      );
    }

    const publications =
      publicationsData?.data
        ?.publications
        ?.nodes ?? [];

    /*
     * Nur die gewünschten Vertriebskanäle auswählen.
     */

    const targetPublications =
      publications.filter(
        (publication) =>
          TARGET_PUBLICATIONS.includes(
            normalizePublicationName(
              publication.name
            )
          )
      );

    const publishedChannels =
      targetPublications.map(
        (publication) =>
          publication.name
      );

    /*
     * Prüfen, welche gewünschten Vertriebskanäle
     * im echten Marktblatt-Shop fehlen.
     */

    const foundNames =
      new Set(
        targetPublications.map(
          (publication) =>
            normalizePublicationName(
              publication.name
            )
        )
      );

    const desiredChannelGroups = [
      {
        label: "Onlineshop",
        aliases: [
          "onlineshop",
          "online store",
        ],
      },
      {
        label: "Google & YouTube",
        aliases: [
          "google & youtube",
        ],
      },
      {
        label:
          "Facebook & Instagram",
        aliases: [
          "facebook & instagram",
        ],
      },
    ];

    const missingChannels =
      desiredChannelGroups
        .filter(
          (group) =>
            !group.aliases.some(
              (alias) =>
                foundNames.has(alias)
            )
        )
        .map(
          (group) =>
            group.label
        );

    /*
     * =====================================================
     * 13. PRODUKT AUF VERTRIEBSKANÄLEN VERÖFFENTLICHEN
     * =====================================================
     */

    if (
      targetPublications.length > 0
    ) {
      const publicationInputs =
        targetPublications.map(
          (publication) => ({
            publicationId:
              publication.id,
          })
        );

      const publishResponse =
        await admin.graphql(
          `#graphql
            mutation PublishProduct(
              $id: ID!
              $input: [PublicationInput!]!
            ) {
              publishablePublish(
                id: $id
                input: $input
              ) {
                userErrors {
                  field
                  message
                }
              }
            }
          `,
          {
            variables: {
              id:
                shopifyProductId,

              input:
                publicationInputs,
            },
          }
        );

      const publishData =
        await publishResponse.json();

      if (
        publishData?.errors?.length
      ) {
        throw new Error(
          publishData.errors
            .map(
              (error) =>
                error.message
            )
            .join(" ")
        );
      }

      const publishErrors =
        publishData?.data
          ?.publishablePublish
          ?.userErrors ?? [];

      if (
        publishErrors.length > 0
      ) {
        throw new Error(
          publishErrors
            .map(
              (error) =>
                error.message
            )
            .join(" ")
        );
      }
    }

/*
 * =====================================================
 * SHOPIFY-VARIANTEN-IDS ZUORDNEN
 * =====================================================
 */

let variantsWithShopifyIds = productVariants;

if (hasMultipleVariants) {
  const makeVariantKey = (options) =>
    JSON.stringify(
      productOptions.map((option) => [
        String(option.name),
        String(options?.[option.name] ?? ""),
      ])
    );

  const shopifyVariantsByOptions = new Map();

  for (const variant of createdShopifyVariants) {
    const selectedOptions = Object.fromEntries(
      (variant.selectedOptions || []).map(
        (option) => [
          option.name,
          option.value,
        ]
      )
    );

    const key = makeVariantKey(selectedOptions);

    if (shopifyVariantsByOptions.has(key)) {
      throw new Error(
        "Shopify hat doppelte Variantenkombinationen zurückgegeben."
      );
    }

    shopifyVariantsByOptions.set(
      key,
      variant.id
    );
  }

  variantsWithShopifyIds = productVariants.map(
    (variant) => {
      const key = makeVariantKey(variant.options);

      const shopifyVariantId =
        shopifyVariantsByOptions.get(key);

      if (!shopifyVariantId) {
        throw new Error(
          `Keine Shopify-ID für Variante ${variant.title || variant.sku || key} gefunden.`
        );
      }

      return {
        ...variant,
        shopifyVariantId,
      };
    }
  );
}

    const updatedProduct =
      await db.marketplaceProduct.update({
        where: {
          id:
            product.id,
        },

        data: {
          /*
           * Shopify-Zuordnung
           */

shopifyProductId,

shopifyVariantId:
  firstVariant?.id ||
  null,

...(hasMultipleVariants
  ? {
      variants: variantsWithShopifyIds,
    }
  : {}),

shopifyHandle:
            createdProduct.handle ||
            null,

          /*
           * Marktblatt-Status
           *
           * Das Produkt wurde gerade durch die App
           * erstellt und veröffentlicht.
           * Deshalb besteht keine Admin-Sperre.
           */

          status:
            "active",

          adminLocked:
            false,

          vendorStatusChangePending:
            false,
        },
      });


    /*
     * =====================================================
     * 15. ERFOLG
     * =====================================================
     */

    return cors(
      Response.json({
        success: true,

message:
  "Produkt wurde an Marktblatt übertragen und aktiviert.",

        product: {
          id:
            updatedProduct.id,

          shopifyProductId:
            updatedProduct.shopifyProductId,

          shopifyVariantId:
            updatedProduct.shopifyVariantId,

          shopifyHandle:
            updatedProduct.shopifyHandle,

          title:
            createdProduct.title,

          vendor:
            createdProduct.vendor,

          status:
            createdProduct.status,

          price:
            finalPrice,

          currency,

          sourceUrl,

          imageCount:
            media.length,
        },
      })
    );

  } catch (error) {
    console.error(
      "PRODUCT PUBLISH ERROR:",
      error
    );

return cors(
  Response.json(
    {
      success: false,

      error:
        error instanceof Error
          ? error.message
          : "Produkt konnte nicht veröffentlicht werden.",

      shopifyProductId:
        createdShopifyProductId,

      requiresReview:
        Boolean(createdShopifyProductId),

      message:
        createdShopifyProductId
          ? "Das Shopify-Produkt wurde bereits angelegt. Die Veröffentlichung ist jedoch fehlgeschlagen. Bitte den Entwurf prüfen, bevor der Vorgang erneut gestartet wird."
          : "Die Veröffentlichung konnte nicht abgeschlossen werden.",
    },
    {
      status: 500,
    }
  )
);
  }
};


/*
 * =========================================================
 * OPTIONS / GET
 * =========================================================
 *
 * CORS-UnterstÃƒÂ¼tzung fÃƒÂ¼r die Shopify
 * Customer Account Extension.
 */

export const loader = async ({ request }) => {

  /*
   * =======================================================
   * CORS PREFLIGHT
   * =======================================================
   */

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,

      headers: {
        "Access-Control-Allow-Origin": "*",

        "Access-Control-Allow-Methods":
          "POST, OPTIONS",

        "Access-Control-Allow-Headers":
          "Authorization, Content-Type",
      },
    });
  }


  /*
   * =======================================================
   * GET NICHT ERLAUBT
   * =======================================================
   */

  return Response.json(
    {
      success: false,

      error:
        "Diese Schnittstelle erwartet eine POST-Anfrage.",
    },
    {
      status: 405,

      headers: {
        "Access-Control-Allow-Origin": "*",
      },
    }
  );
};
