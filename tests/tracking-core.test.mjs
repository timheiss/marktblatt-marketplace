import test from "node:test";
import assert from "node:assert/strict";

import {
  TRACKING_TIME_ZONE,
  BESTSELLER_WINDOW_DAYS,
  TRACKING_EVENT_RETENTION_HOURS,
  TRACKING_EVENT_TYPES,
  normalizeTrackingProductId,
  validateTrackingEvent,
  getTrackingDate,
  getBestsellerDateRange,
  getTrackingEventExpiry,
} from "../app/services/tracking-core.server.js";

const validEvent = Object.freeze({
  eventId: "550e8400-e29b-41d4-a716-446655440000",
  productId: "123456789",
  eventType: "product_view",
});

const DAY_MS = 86400000;

// =======================================================
// PRODUCT IDENTIFICATION
// =======================================================

test("Valid numeric product ID string", () => {
  assert.equal(
    normalizeTrackingProductId("123456789"),
    "gid://shopify/Product/123456789"
  );
});

test("Large product ID preserved without rounding", () => {
  assert.equal(
    normalizeTrackingProductId("9007199254740993"),
    "gid://shopify/Product/9007199254740993"
  );
});

test("Numeric JavaScript product ID rejected", () => {
  assert.equal(normalizeTrackingProductId(123), null);
});

test("Invalid product ID formats rejected", () => {
  for (const value of [
    "",
    "0",
    "-1",
    "001",
    "1.5",
    "1e10",
    "123abc",
    " 123",
    "123 ",
    "gid://shopify/Product/123",
    null,
    undefined,
    [],
    {},
  ]) {
    assert.equal(
      normalizeTrackingProductId(value),
      null
    );
  }
});

test("Product ID length boundary", () => {
  const valid = "12345678901234567890";
  const invalid = "123456789012345678901";

  assert.equal(
    normalizeTrackingProductId(valid),
    `gid://shopify/Product/${valid}`
  );

  assert.equal(
    normalizeTrackingProductId(invalid),
    null
  );
});

// =======================================================
// EVENT VALIDATION
// =======================================================

test("Product view accepted and normalized", () => {
  assert.deepEqual(
    validateTrackingEvent(validEvent),
    {
      valid: true,
      event: {
        eventId: validEvent.eventId,
        shopifyProductId:
          "gid://shopify/Product/123456789",
        eventType: "product_view",
      },
    }
  );
});

test("Outbound click accepted", () => {
  const result = validateTrackingEvent({
    ...validEvent,
    eventType: TRACKING_EVENT_TYPES.OUTBOUND_CLICK,
  });

  assert.equal(result.valid, true);
  assert.equal(
    result.event.eventType,
    "outbound_click"
  );
});

test("Unknown event types rejected", () => {
  for (const eventType of [
    "purchase",
    "page_view",
    "add_to_cart",
    "PRODUCT_VIEW",
    "",
    null,
  ]) {
    assert.equal(
      validateTrackingEvent({
        ...validEvent,
        eventType,
      }).valid,
      false
    );
  }
});

test("Invalid event UUID rejected", () => {
  for (const eventId of [
    "",
    "invalid",
    "550e8400-e29b-11d4-a716-446655440000",
    "550e8400-e29b-41d4-0716-446655440000",
    null,
    123,
  ]) {
    assert.equal(
      validateTrackingEvent({
        ...validEvent,
        eventId,
      }).valid,
      false
    );
  }
});

test("Uppercase UUID normalized", () => {
  const result = validateTrackingEvent({
    ...validEvent,
    eventId: validEvent.eventId.toUpperCase(),
  });

  assert.equal(result.valid, true);
  assert.equal(
    result.event.eventId,
    validEvent.eventId
  );
});

test("Client supplied customer ID rejected", () => {
  const result = validateTrackingEvent({
    ...validEvent,
    customerId: "client-supplied",
  });

  assert.equal(result.valid, false);
  assert.equal(result.reason, "unexpected_field");
});

test("Client supplied date rejected", () => {
  const result = validateTrackingEvent({
    ...validEvent,
    date: "2026-01-01",
  });

  assert.equal(result.valid, false);
  assert.equal(result.reason, "unexpected_field");
});

test("Additional payload fields rejected", () => {
  for (const key of [
    "shop",
    "publicationId",
    "eligible",
    "createdAt",
    "expiresAt",
    "productViews",
    "outboundClicks",
  ]) {
    assert.equal(
      validateTrackingEvent({
        ...validEvent,
        [key]: true,
      }).valid,
      false
    );
  }
});

test("Invalid payloads rejected", () => {
  for (const value of [
    null,
    undefined,
    [],
    "",
    123,
    {},
    true,
  ]) {
    assert.equal(
      validateTrackingEvent(value).valid,
      false
    );
  }
});

test("Missing required event fields rejected", () => {
  for (const key of Object.keys(validEvent)) {
    const payload = { ...validEvent };

    delete payload[key];

    assert.equal(
      validateTrackingEvent(payload).valid,
      false
    );
  }
});

// =======================================================
// STATISTICS DATE AND TIME ZONE
// =======================================================

test("Berlin time zone configured", () => {
  assert.equal(
    TRACKING_TIME_ZONE,
    "Europe/Berlin"
  );
});

test("Berlin winter midnight", () => {
  assert.equal(
    getTrackingDate(
      new Date("2026-12-29T23:30:00Z")
    ).toISOString(),
    "2026-12-30T00:00:00.000Z"
  );
});

test("Berlin summer midnight", () => {
  assert.equal(
    getTrackingDate(
      new Date("2026-07-01T22:30:00Z")
    ).toISOString(),
    "2026-07-02T00:00:00.000Z"
  );
});

test("Exact Berlin midnight boundary", () => {
  assert.equal(
    getTrackingDate(
      new Date("2026-12-30T22:59:59.999Z")
    ).toISOString(),
    "2026-12-30T00:00:00.000Z"
  );

  assert.equal(
    getTrackingDate(
      new Date("2026-12-30T23:00:00.000Z")
    ).toISOString(),
    "2026-12-31T00:00:00.000Z"
  );
});

test("Invalid server date rejected", () => {
  for (const value of [
    new Date("invalid"),
    "2026-12-30",
    null,
    123,
  ]) {
    assert.throws(
      () => getTrackingDate(value),
      TypeError
    );
  }
});

// =======================================================
// BESTSELLER WINDOW - 14 CALENDAR DAYS
// =======================================================

test("Bestseller configuration is 14 calendar days", () => {
  assert.equal(BESTSELLER_WINDOW_DAYS, 14);
});

test("Bestseller range includes today and previous 13 days", () => {
  const range = getBestsellerDateRange(
    new Date("2026-12-30T08:00:00Z")
  );

  assert.equal(range.days, 14);

  assert.equal(
    range.startDate.toISOString(),
    "2026-12-17T00:00:00.000Z"
  );

  assert.equal(
    range.endDate.toISOString(),
    "2026-12-30T00:00:00.000Z"
  );

  assert.equal(
    range.endExclusive.toISOString(),
    "2026-12-31T00:00:00.000Z"
  );

  assert.equal(
    (range.endExclusive - range.startDate) / DAY_MS,
    14
  );
});

test("Bestseller range across year boundary", () => {
  const range = getBestsellerDateRange(
    new Date("2027-01-05T12:00:00Z")
  );

  assert.equal(
    range.startDate.toISOString(),
    "2026-12-23T00:00:00.000Z"
  );

  assert.equal(
    range.endExclusive.toISOString(),
    "2027-01-06T00:00:00.000Z"
  );
});

test("Bestseller range across summer time change", () => {
  const range = getBestsellerDateRange(
    new Date("2026-03-30T12:00:00Z")
  );

  assert.equal(
    range.startDate.toISOString(),
    "2026-03-17T00:00:00.000Z"
  );

  assert.equal(
    (range.endExclusive - range.startDate) / DAY_MS,
    14
  );
});

test("Bestseller range across winter time change", () => {
  const range = getBestsellerDateRange(
    new Date("2026-10-26T12:00:00Z")
  );

  assert.equal(
    range.startDate.toISOString(),
    "2026-10-13T00:00:00.000Z"
  );

  assert.equal(
    (range.endExclusive - range.startDate) / DAY_MS,
    14
  );
});

// =======================================================
// EVENT RETENTION
// =======================================================

test("Event retention configured to 24 hours", () => {
  assert.equal(
    TRACKING_EVENT_RETENTION_HOURS,
    24
  );
});

test("Event expiry is exactly 24 elapsed hours", () => {
  for (const value of [
    "2026-12-30T08:00:00Z",
    "2026-03-28T12:00:00Z",
    "2026-10-24T12:00:00Z",
  ]) {
    const now = new Date(value);
    const expiry = getTrackingEventExpiry(now);

    assert.equal(expiry - now, DAY_MS);
    assert.equal(now.toISOString(), new Date(value).toISOString());
  }
});

test("Invalid event expiry date rejected", () => {
  assert.throws(
    () => getTrackingEventExpiry(new Date("invalid")),
    TypeError
  );
});
