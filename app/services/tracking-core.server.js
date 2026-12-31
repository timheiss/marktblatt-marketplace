export const TRACKING_TIME_ZONE = "Europe/Berlin";

export const BESTSELLER_WINDOW_DAYS = 14;

export const TRACKING_EVENT_RETENTION_HOURS = 24;

export const TRACKING_EVENT_TYPES = Object.freeze({
  PRODUCT_VIEW: "product_view",
  OUTBOUND_CLICK: "outbound_click",
});

const PRODUCT_ID_PATTERN = /^[1-9]\d{0,19}$/;

const EVENT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ALLOWED_FIELDS = new Set([
  "eventId",
  "productId",
  "eventType",
]);

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TRACKING_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function assertValidDate(value) {
  if (
    !(value instanceof Date) ||
    !Number.isFinite(value.getTime())
  ) {
    throw new TypeError("Invalid date.");
  }
}

export function normalizeTrackingProductId(value) {
  if (
    typeof value !== "string" ||
    !PRODUCT_ID_PATTERN.test(value)
  ) {
    return null;
  }

  return `gid://shopify/Product/${value}`;
}

export function validateTrackingEvent(payload) {
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return {
      valid: false,
      reason: "invalid_payload",
    };
  }

  if (
    Object.keys(payload).some(
      (key) => !ALLOWED_FIELDS.has(key)
    )
  ) {
    return {
      valid: false,
      reason: "unexpected_field",
    };
  }

  const { eventId, productId, eventType } = payload;

  if (
    typeof eventId !== "string" ||
    !EVENT_ID_PATTERN.test(eventId)
  ) {
    return {
      valid: false,
      reason: "invalid_event_id",
    };
  }

  const shopifyProductId =
    normalizeTrackingProductId(productId);

  if (!shopifyProductId) {
    return {
      valid: false,
      reason: "invalid_product_id",
    };
  }

  if (
    eventType !== TRACKING_EVENT_TYPES.PRODUCT_VIEW &&
    eventType !== TRACKING_EVENT_TYPES.OUTBOUND_CLICK
  ) {
    return {
      valid: false,
      reason: "invalid_event_type",
    };
  }

  return {
    valid: true,
    event: {
      eventId: eventId.toLowerCase(),
      shopifyProductId,
      eventType,
    },
  };
}

export function getTrackingDate(now = new Date()) {
  assertValidDate(now);

  const parts = Object.fromEntries(
    dateFormatter
      .formatToParts(now)
      .map(({ type, value }) => [type, value])
  );

  return new Date(
    `${parts.year}-${parts.month}-${parts.day}T00:00:00.000Z`
  );
}

export function getBestsellerDateRange(now = new Date()) {
  const endDate = getTrackingDate(now);

  const startDate = new Date(endDate.getTime());

  startDate.setUTCDate(
    startDate.getUTCDate() - (BESTSELLER_WINDOW_DAYS - 1)
  );

  const endExclusive = new Date(endDate.getTime());

  endExclusive.setUTCDate(
    endExclusive.getUTCDate() + 1
  );

  return {
    startDate,
    endDate,
    endExclusive,
    days: BESTSELLER_WINDOW_DAYS,
  };
}

export function getTrackingEventExpiry(now = new Date()) {
  assertValidDate(now);

  return new Date(
    now.getTime() +
      TRACKING_EVENT_RETENTION_HOURS * 60 * 60 * 1000
  );
}
