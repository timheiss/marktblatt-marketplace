import test from "node:test";
import assert from "node:assert/strict";

import {
  readTrackingRequest,
  TRACKING_REQUEST_CONFIG,
} from "../app/services/tracking-request.server.js";

const url =
  "https://example.com/api/marktblatt/tracking";

const payload = Object.freeze({
  eventId: "550e8400-e29b-41d4-a716-446655440000",
  productId: "123456789",
  eventType: "product_view",
});

const json = JSON.stringify(payload);
const encoder = new TextEncoder();

function request(body = json, options = {}) {
  return new Request(url, {
    method: "POST",
    body,
    duplex: "half",
    ...options,
    headers: {
      "content-type": "application/json",
      ...options.headers,
    },
  });
}

async function expectStatus(req, status, reason) {
  const result = await readTrackingRequest(req);

  assert.equal(result.valid, false);
  assert.equal(result.status, status);

  if (reason) {
    assert.equal(result.reason, reason);
  }
}

test("Request configuration correct", () => {
  assert.deepEqual(
    TRACKING_REQUEST_CONFIG,
    {
      maxBodyBytes: 1024,
      bodyTimeoutMs: 3000,
    }
  );
});

test("Valid product view accepted", async () => {
  const result = await readTrackingRequest(request());

  assert.equal(result.valid, true);
  assert.deepEqual(result.payload, payload);

  assert.equal(
    result.event.shopifyProductId,
    "gid://shopify/Product/123456789"
  );
});

test("Valid outbound click accepted", async () => {
  const result = await readTrackingRequest(
    request(JSON.stringify({
      ...payload,
      eventType: "outbound_click",
    }))
  );

  assert.equal(result.valid, true);
  assert.equal(
    result.event.eventType,
    "outbound_click"
  );
});

test("Uppercase UUID normalized", async () => {
  const result = await readTrackingRequest(
    request(JSON.stringify({
      ...payload,
      eventId: payload.eventId.toUpperCase(),
    }))
  );

  assert.equal(result.valid, true);
  assert.equal(
    result.payload.eventId,
    payload.eventId
  );
});

test("Invalid request object rejected", async () => {
  await expectStatus(null, 400, "invalid_request");
});

test("Non POST methods rejected", async () => {
  for (const method of [
    "GET", "HEAD", "PUT", "PATCH",
    "DELETE", "OPTIONS",
  ]) {
    await expectStatus(
      new Request(url, { method }),
      405,
      "method_not_allowed"
    );
  }
});

test("Missing content type rejected", async () => {
  await expectStatus(
    new Request(url, {
      method: "POST",
      body: encoder.encode(json),
    }),
    415,
    "unsupported_content_type"
  );
});

test("Unsupported content types rejected", async () => {
  for (const type of [
    "text/plain",
    "text/html",
    "application/x-www-form-urlencoded",
    "multipart/form-data",
    "application/jsonp",
    "application/json; charset=iso-8859-1",
  ]) {
    await expectStatus(
      request(json, {
        headers: { "content-type": type },
      }),
      415,
      "unsupported_content_type"
    );
  }
});

test("UTF8 JSON content type accepted", async () => {
  for (const type of [
    "application/json; charset=UTF-8",
    'application/json; charset="utf-8"',
    "Application/JSON",
  ]) {
    const result = await readTrackingRequest(
      request(json, {
        headers: { "content-type": type },
      })
    );

    assert.equal(result.valid, true);
  }
});

test("Compressed request rejected", async () => {
  await expectStatus(
    request(json, {
      headers: { "content-encoding": "gzip" },
    }),
    415,
    "unsupported_content_encoding"
  );
});

test("Identity content encoding accepted", async () => {
  const result = await readTrackingRequest(
    request(json, {
      headers: { "content-encoding": "identity" },
    })
  );

  assert.equal(result.valid, true);
});

test("Oversized declared length rejected", async () => {
  await expectStatus(
    request(json, {
      headers: { "content-length": "1025" },
    }),
    413,
    "body_too_large"
  );
});

test("Invalid declared lengths rejected", async () => {
  for (const length of [
    "-1", "1.5", "abc", "1e2", "100, 100",
  ]) {
    await expectStatus(
      request(json, {
        headers: { "content-length": length },
      }),
      400,
      "invalid_content_length"
    );
  }
});

test("Zero declared length rejected", async () => {
  await expectStatus(
    request(json, {
      headers: { "content-length": "0" },
    }),
    400,
    "empty_body"
  );
});

test("Correct declared length accepted", async () => {
  const result = await readTrackingRequest(
    request(json, {
      headers: {
        "content-length":
          String(encoder.encode(json).byteLength),
      },
    })
  );

  assert.equal(result.valid, true);
});

test("Incorrect declared length rejected", async () => {
  await expectStatus(
    request(json, {
      headers: { "content-length": "10" },
    }),
    400,
    "content_length_mismatch"
  );
});

test("Exact 1024 byte body accepted", async () => {
  const body = json.padEnd(1024, " ");

  const result = await readTrackingRequest(
    request(body)
  );

  assert.equal(result.valid, true);
});

test("Actual body over limit rejected", async () => {
  await expectStatus(
    request(json.padEnd(1025, " ")),
    413,
    "body_too_large"
  );
});

test("False content length cannot bypass limit", async () => {
  await expectStatus(
    request(json.padEnd(1025, " "), {
      headers: { "content-length": "100" },
    }),
    413,
    "body_too_large"
  );
});

test("Multiple stream chunks accepted", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(json.slice(0, 30))
      );

      controller.enqueue(
        encoder.encode(json.slice(30))
      );

      controller.close();
    },
  });

  const result = await readTrackingRequest(
    request(stream)
  );

  assert.equal(result.valid, true);
});

test("Oversized stream cancelled", async () => {
  let cancelled = false;

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(600));
      controller.enqueue(new Uint8Array(600));
    },

    cancel() {
      cancelled = true;
    },
  });

  await expectStatus(
    request(stream),
    413,
    "body_too_large"
  );

  assert.equal(cancelled, true);
});

test("Byte limit counts bytes not characters", async () => {
  await expectStatus(
    request("ä".repeat(600)),
    413,
    "body_too_large"
  );
});

test("Empty body rejected", async () => {
  await expectStatus(
    request(""),
    400,
    "empty_body"
  );
});

test("Missing body rejected", async () => {
  await expectStatus(
    request(null),
    400,
    "body_unavailable"
  );
});

test("Invalid JSON rejected", async () => {
  await expectStatus(
    request("{invalid"),
    400,
    "invalid_json"
  );
});

test("Invalid UTF8 rejected", async () => {
  await expectStatus(
    request(new Uint8Array([0xc3, 0x28])),
    400,
    "invalid_json"
  );
});

test("Unexpected payload fields rejected", async () => {
  await expectStatus(
    request(JSON.stringify({
      ...payload,
      customerId: "forged-customer",
    })),
    400,
    "unexpected_field"
  );
});

test("Invalid event type rejected", async () => {
  await expectStatus(
    request(JSON.stringify({
      ...payload,
      eventType: "purchase",
    })),
    400,
    "invalid_event_type"
  );
});

test("Consumed body rejected", async () => {
  const req = request();

  await req.text();

  await expectStatus(
    req,
    400,
    "body_unavailable"
  );
});

test("Locked body rejected", async () => {
  const req = request();
  const reader = req.body.getReader();

  try {
    await expectStatus(
      req,
      400,
      "body_unavailable"
    );
  } finally {
    reader.releaseLock();
  }
});

test("Stream read failure handled", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.error(
        new Error("Simulated stream failure")
      );
    },
  });

  await expectStatus(
    request(stream),
    400,
    "body_read_error"
  );
});

test("Slow body times out and is cancelled", {
  timeout: 6000,
}, async () => {
  let cancelled = false;

  const stream = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });

  await expectStatus(
    request(stream),
    408,
    "body_timeout"
  );

  assert.equal(cancelled, true);
});

test("Aborted request rejected", async () => {
  const controller = new AbortController();
  controller.abort();

  await expectStatus(
    request(json, {
      signal: controller.signal,
    }),
    400,
    "body_unavailable"
  );
});

test("Abort during body reading cancels stream", {
  timeout: 2000,
}, async () => {
  const controller = new AbortController();
  let cancelled = false;

  const stream = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });

  const pending = readTrackingRequest(
    request(stream, {
      signal: controller.signal,
    })
  );

  controller.abort();

  const result = await pending;

  assert.equal(result.status, 400);
  assert.equal(result.reason, "request_aborted");
  assert.equal(cancelled, true);
});

test("Unresponsive stream cancellation cannot block timeout", {
  timeout: 6000,
}, async () => {
  const stream = new ReadableStream({
    cancel() {
      return new Promise(() => {});
    },
  });

  await expectStatus(
    request(stream),
    408,
    "body_timeout"
  );
});
