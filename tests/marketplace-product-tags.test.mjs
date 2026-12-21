import assert from "node:assert/strict";

import {
  buildVendorProductTag,
  buildVendorDomainTag,
  buildMainCategoryProductTag,
  buildMarketplaceProductTags,
  addVendorProductTag,
} from "../app/services/vendor-product-tag.server.js";

import {
  buildMarktblattCategoryTags,
  getPrimaryMarktblattCategories,
} from "../app/marktblatt-taxonomy.server.js";

const vendor = {
  verificationStatus: "verified",
  verificationCompanyName:
    "Heissenbüttel UG (haftungsbeschränkt)",
  verificationShopUrl:
    "https://www.fe-ho.com",
};

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

await test("Verifizierter Unternehmensname", () => {
  assert.equal(
    buildVendorProductTag(vendor),
    "Heissenbüttel UG (haftungsbeschränkt)"
  );
});

await test("Anbietername FE-HO", () => {
  assert.equal(
    buildVendorDomainTag(vendor),
    "fe-ho"
  );
});

await test("Domainvarianten und URL-Pfade", () => {
  for (const url of [
    "www.fe-ho.com",
    "https://fe-ho.com",
    "https://shop.fe-ho.com",
    "https://WWW.FE-HO.COM/products/test",
  ]) {
    assert.equal(
      buildVendorDomainTag({
        ...vendor,
        verificationShopUrl: url,
      }),
      "fe-ho"
    );
  }
});

await test("Mehrteilige Domainendungen", () => {
  assert.equal(
    buildVendorDomainTag({
      ...vendor,
      verificationShopUrl:
        "https://shop.beispiel.co.uk",
    }),
    "beispiel"
  );
});

await test("Hauptkategorie Uhren und Schmuck", () => {
  assert.equal(
    buildMainCategoryProductTag("jewelry-watches"),
    "Uhren & Schmuck"
  );
});

await test("Gemeinsame Produkt-Tags", () => {
  const tags = buildMarketplaceProductTags({
    vendorProfile: vendor,
    categoryId: "jewelry-watches",
  });

  assert.deepEqual(tags, [
    "Heissenbüttel UG (haftungsbeschränkt)",
    "fe-ho",
    "Uhren & Schmuck",
  ]);

  console.log(JSON.stringify(tags, null, 2));
});

await test("Nicht verifizierter Anbieter", () => {
  const profile = {
    ...vendor,
    verificationStatus: "pending",
  };

  assert.equal(
    buildVendorProductTag(profile),
    null
  );

  assert.equal(
    buildVendorDomainTag(profile),
    null
  );
});

await test("Ungueltige und gehostete Domains", () => {
  for (const url of [
    "",
    "localhost",
    "127.0.0.1",
    "https://test.myshopify.com",
    "https://test.wordpress.com",
    "https://user:password@fe-ho.com",
    "https://fe-ho.com:8080",
  ]) {
    assert.equal(
      buildVendorDomainTag({
        ...vendor,
        verificationShopUrl: url,
      }),
      null
    );
  }
});

await test("Doppelte Tags vermeiden", () => {
  const tags = buildMarketplaceProductTags({
    vendorProfile: {
      ...vendor,
      verificationCompanyName: "FE-HO",
    },
    categoryId: "jewelry-watches",
  });

  assert.deepEqual(tags, [
    "FE-HO",
    "Uhren & Schmuck",
  ]);
});

await test("Sekundaere und unbekannte Kategorien", () => {
  for (const id of [
    "gifts",
    "seasonal",
    "unknown",
    null,
  ]) {
    assert.equal(
      buildMainCategoryProductTag(id),
      null
    );
  }
});

await test("Technische Kategorie-Tags unveraendert", () => {
  for (const category of getPrimaryMarktblattCategories()) {
    const [subcategoryId] =
      category.subcategories[0];

    assert.deepEqual(
      buildMarktblattCategoryTags(
        category.id,
        subcategoryId
      ),
      [
        `mb:category:${category.id}`,
        `mb:subcategory:${subcategoryId}`,
      ]
    );
  }
});

await test("Bestehende Tags bleiben erhalten", async () => {
  const productId =
    "gid://shopify/Product/100001";

  const existingTags = [
    "Vorhandener Tag",
    "mb:category:jewelry-watches",
  ];

  const tags = buildMarketplaceProductTags({
    vendorProfile: vendor,
    categoryId: "jewelry-watches",
  });

  let calls = 0;

  const admin = {
    async graphql(query, options) {
      calls++;

      assert.match(query, /tagsAdd\(/);
      assert.doesNotMatch(query, /tagsRemove\(/);
      assert.doesNotMatch(query, /productUpdate\(/);

      assert.equal(
        options.variables.id,
        productId
      );

      assert.deepEqual(
        options.variables.tags,
        tags
      );

      existingTags.push(
        ...options.variables.tags
      );

      return {
        ok: true,
        async json() {
          return {
            data: {
              tagsAdd: {
                node: { id: productId },
                userErrors: [],
              },
            },
          };
        },
      };
    },
  };

  const result = await addVendorProductTag({
    admin,
    productId,
    tags,
  });

  assert.equal(result.success, true);
  assert.equal(calls, 1);

  assert.deepEqual(existingTags, [
    "Vorhandener Tag",
    "mb:category:jewelry-watches",
    ...tags,
  ]);
});

console.log("");
console.log(`Alle ${passed} Produkt-Tag-Tests bestanden.`);

console.log("");
console.log("=== Hauptkategorien: Tag-Abdeckung ===");

const categories = getPrimaryMarktblattCategories();

const supported = categories.filter(category =>
  buildMainCategoryProductTag(category.id) !== null
);

const skipped = categories.filter(category =>
  buildMainCategoryProductTag(category.id) === null
);

console.log("Hauptkategorien insgesamt:", categories.length);
console.log("Lesbare Tags:", supported.length);
console.log("Uebersprungene Kategorien:", skipped.length);

for (const category of skipped) {
  console.log("Uebersprungen:", category.name);
}

console.log("");
console.log("Echte API-Schreiboperationen: 0");
