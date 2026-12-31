import {
  validateTrackingEvent,
} from "./tracking-core.server.js";

export const TRACKING_REQUEST_CONFIG = Object.freeze({
  maxBodyBytes: 1024,
  bodyTimeoutMs: 3000,
});

function rejected(status, reason) {
  return {
    valid: false,
    status,
    reason,
  };
}

export async function readTrackingRequest(request) {
  if (!(request instanceof Request)) {
    return rejected(400, "invalid_request");
  }

  if (request.method !== "POST") {
    return rejected(405, "method_not_allowed");
  }

  const contentType =
    request.headers.get("content-type") ?? "";

  if (
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?\s*$/i
      .test(contentType)
  ) {
    return rejected(415, "unsupported_content_type");
  }

  const encoding =
    request.headers.get("content-encoding");

  if (
    encoding !== null &&
    encoding.trim().toLowerCase() !== "identity"
  ) {
    return rejected(415, "unsupported_content_encoding");
  }

  const declaredLength =
    request.headers.get("content-length");

  let expectedLength = null;

  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) {
      return rejected(400, "invalid_content_length");
    }

    expectedLength = Number(declaredLength);

    if (
      !Number.isSafeInteger(expectedLength) ||
      expectedLength >
        TRACKING_REQUEST_CONFIG.maxBodyBytes
    ) {
      return rejected(413, "body_too_large");
    }

    if (expectedLength === 0) {
      return rejected(400, "empty_body");
    }
  }

  if (
    !request.body ||
    request.bodyUsed ||
    request.body.locked ||
    request.signal.aborted
  ) {
    return rejected(400, "body_unavailable");
  }

  let reader;
  let timer;
  let abortHandler;
  let finished = false;

  try {
    reader = request.body.getReader();

    const timeout = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve({ timedOut: true }),
        TRACKING_REQUEST_CONFIG.bodyTimeoutMs
      );
    });

    const aborted = new Promise((resolve) => {
      abortHandler = () =>
        resolve({ aborted: true });

      request.signal.addEventListener(
        "abort",
        abortHandler,
        { once: true }
      );

      if (request.signal.aborted) {
        abortHandler();
      }
    });

    const buffer = new Uint8Array(
      TRACKING_REQUEST_CONFIG.maxBodyBytes
    );

    let total = 0;

    while (true) {
      const result = await Promise.race([
        reader.read(),
        timeout,
        aborted,
      ]);

      if (result.timedOut) {
        return rejected(408, "body_timeout");
      }

      if (result.aborted) {
        return rejected(400, "request_aborted");
      }

      if (result.done) {
        finished = true;
        break;
      }

      if (!(result.value instanceof Uint8Array)) {
        return rejected(400, "invalid_body_chunk");
      }

      const size = result.value.byteLength;

      if (
        size >
        TRACKING_REQUEST_CONFIG.maxBodyBytes - total
      ) {
        return rejected(413, "body_too_large");
      }

      buffer.set(result.value, total);
      total += size;
    }

    if (total === 0) {
      return rejected(400, "empty_body");
    }

    if (
      expectedLength !== null &&
      expectedLength !== total
    ) {
      return rejected(400, "content_length_mismatch");
    }

    let payload;

    try {
      const text = new TextDecoder(
        "utf-8",
        { fatal: true }
      ).decode(buffer.subarray(0, total));

      payload = JSON.parse(text);
    } catch {
      return rejected(400, "invalid_json");
    }

    const validation =
      validateTrackingEvent(payload);

    if (!validation.valid) {
      return rejected(400, validation.reason);
    }

    return {
      valid: true,
      payload: {
        eventId: validation.event.eventId,
        productId: payload.productId,
        eventType: validation.event.eventType,
      },
      event: validation.event,
    };
  } catch {
    return rejected(400, "body_read_error");
  } finally {
    clearTimeout(timer);

    if (abortHandler) {
      request.signal.removeEventListener(
        "abort",
        abortHandler
      );
    }

    if (reader) {
      if (!finished) {
        try {
          // Do not wait indefinitely for stream cancellation.
          void reader.cancel().catch(() => {});
        } catch {
          // Cancellation must not replace the response.
        }
      }

      try {
        reader.releaseLock();
      } catch {
        // Release failure must not replace the response.
      }
    }
  }
}
