import test from "node:test";
import assert from "node:assert/strict";

import {
  readTrackingDiagnostics,
} from "../app/services/tracking-diagnostics.server.js";

const shop = "0yr6cb-b4.myshopify.com";

const publicationId =
  "gid://shopify/Publication/342834905433";

function fixture() {
  const env = {
    MARKTBLATT_SHOP: shop,
    MARKTBLATT_TRACKING_PUBLICATION_ID: publicationId,
    MARKTBLATT_TRACKING_ENABLED: "false",
    MARKTBLATT_TRACKING_CLEANUP_ENABLED: "false",
  };

  const payload = {
    data: {
      shop: {
        myshopifyDomain: shop,
      },
      currentAppInstallation: {
        accessScopes: [
          { handle: "write_app_proxy" },
          { handle: "read_publications" },
        ],
      },
      publications: {
        nodes: [
          {
            id: publicationId,
            name: "Online Store",
          },
        ],
        pageInfo: {
          hasNextPage: false,
        },
      },
    },
  };

  let calls = 0;

  const admin = {
    async graphql(query, options) {
      calls++;

      assert.match(query, /currentAppInstallation/);
      assert.match(query, /publications/);
      assert.doesNotMatch(query, /\bmutation\b/);
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.tries, 1);

      return Response.json(payload);
    },
  };

  return {
    env,
    payload,
    admin,
    calls: () => calls,
    run: (overrides = {}) =>
      readTrackingDiagnostics({
        admin,
        shop,
        env,
        ...overrides,
      }),
  };
}

test("Correct tracking configuration accepted", async () => {
  const t = fixture();
  const result = await t.run();

  assert.equal(result.success, true);
  assert.equal(result.ready, true);
  assert.equal(result.shopCorrect, true);
  assert.equal(result.proxyScope, true);
  assert.equal(result.publicationScope, true);
  assert.equal(result.publicationCorrect, true);
  assert.equal(result.trackingEnabled, false);
  assert.equal(result.cleanupEnabled, false);
});

test("Foreign shop rejected before API access", async () => {
  const t = fixture();

  await assert.rejects(
    t.run({ shop: "foreign.myshopify.com" }),
    /invalid_shop/
  );

  assert.equal(t.calls(), 0);
});

test("Wrong remote shop rejected", async () => {
  const t = fixture();

  t.payload.data.shop.myshopifyDomain =
    "foreign.myshopify.com";

  await assert.rejects(
    t.run(),
    /diagnostics_incomplete/
  );
});

test("Missing proxy permission detected", async () => {
  const t = fixture();

  t.payload.data.currentAppInstallation.accessScopes = [
    { handle: "read_publications" },
  ];

  const result = await t.run();

  assert.equal(result.proxyScope, false);
  assert.equal(result.ready, false);
});

test("Missing publication permission detected", async () => {
  const t = fixture();

  t.payload.data.currentAppInstallation.accessScopes = [
    { handle: "write_app_proxy" },
  ];

  const result = await t.run();

  assert.equal(result.publicationScope, false);
  assert.equal(result.ready, false);
});

test("Wrong configured publication detected", async () => {
  const t = fixture();

  t.env.MARKTBLATT_TRACKING_PUBLICATION_ID =
    "gid://shopify/Publication/999";

  const result = await t.run();

  assert.equal(result.publicationCorrect, false);
  assert.equal(result.ready, false);
});

test("Missing publication detected", async () => {
  const t = fixture();

  t.payload.data.publications.nodes = [];

  const result = await t.run();

  assert.equal(result.publicationCorrect, false);
  assert.equal(result.ready, false);
});

test("German publication name accepted", async () => {
  const t = fixture();

  t.payload.data.publications.nodes[0].name =
    "Onlineshop";

  assert.equal((await t.run()).ready, true);
});

test("Wrong publication name detected", async () => {
  const t = fixture();

  t.payload.data.publications.nodes[0].name =
    "Point of Sale";

  assert.equal((await t.run()).ready, false);
});

test("Wrong environment shop detected", async () => {
  const t = fixture();

  t.env.MARKTBLATT_SHOP =
    "foreign.myshopify.com";

  const result = await t.run();

  assert.equal(result.shopCorrect, false);
  assert.equal(result.ready, false);
});

test("Incomplete publication list rejected", async () => {
  const t = fixture();

  t.payload.data.publications.pageInfo.hasNextPage =
    true;

  await assert.rejects(
    t.run(),
    /diagnostics_incomplete/
  );
});

test("GraphQL errors rejected", async () => {
  const t = fixture();

  t.payload.errors = [
    { message: "Simulated API error" },
  ];

  await assert.rejects(
    t.run(),
    /diagnostics_incomplete/
  );
});

test("HTTP errors rejected", async () => {
  const t = fixture();

  t.admin.graphql = async () =>
    new Response(null, { status: 503 });

  await assert.rejects(
    t.run(),
    /diagnostics_unavailable/
  );
});

test("Activation flags reported correctly", async () => {
  const t = fixture();

  t.env.MARKTBLATT_TRACKING_ENABLED = "true";
  t.env.MARKTBLATT_TRACKING_CLEANUP_ENABLED = "true";

  const result = await t.run();

  assert.equal(result.trackingEnabled, true);
  assert.equal(result.cleanupEnabled, true);
});

test("Secrets excluded from diagnostics result", async () => {
  const t = fixture();

  t.env.SHOPIFY_API_SECRET = "simulated-secret";
  t.env.DATABASE_URL = "simulated-database";
  t.env.STRIPE_SECRET_KEY = "simulated-stripe";

  const result = JSON.stringify(await t.run());

  assert.doesNotMatch(result, /simulated-secret/);
  assert.doesNotMatch(result, /simulated-database/);
  assert.doesNotMatch(result, /simulated-stripe/);
});