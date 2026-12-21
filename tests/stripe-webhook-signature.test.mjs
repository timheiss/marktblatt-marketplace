import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";

import {
  verifyStripeWebhook,
  STRIPE_API_VERSION,
} from "../app/services/stripe-api.server.js";

const secret =
  "whsec_" + randomBytes(32).toString("hex");

const wrongSecret =
  "whsec_" + randomBytes(32).toString("hex");

const previousSecret =
  process.env.STRIPE_WEBHOOK_SECRET;

const previousKey =
  process.env.STRIPE_SECRET_KEY;

process.env.STRIPE_WEBHOOK_SECRET = secret;

// Artificial key for local SDK initialization only.
process.env.STRIPE_SECRET_KEY =
  "rk_live_" + randomBytes(32).toString("hex");

// Prevent accidental network access.
globalThis.fetch = async () => {
  throw new Error("NETWORK_ACCESS_FORBIDDEN");
};

const now = Math.floor(Date.now() / 1000);

const event = {
  id: "evt_100001",
  object: "event",
  type: "customer.subscription.updated",
  api_version: STRIPE_API_VERSION,
  livemode: true,
  created: now,

  data: {
    object: {
      object: "subscription",
      id: "sub_100001",
    },
  },
};

const payload = JSON.stringify(event);

let passed = 0;

async function test(name, operation) {
  await operation();
  passed++;
  console.log(`OK ${passed}: ${name}`);
}

function sign(
  body,
  {
    timestamp = now,
    signingSecret = secret,
  } = {}
) {
  const digest = createHmac(
    "sha256",
    signingSecret
  )
    .update(`${timestamp}.${body}`, "utf8")
    .digest("hex");

  return `t=${timestamp},v1=${digest}`;
}

function verify(body, signature) {
  return verifyStripeWebhook(
    Buffer.from(body, "utf8"),
    signature
  );
}

try {
  await test(
    "Gueltige kryptografische Signatur akzeptiert",
    () => {
      const result = verify(
        payload,
        sign(payload)
      );

      assert.equal(result.id, event.id);
      assert.equal(result.type, event.type);
      assert.equal(result.livemode, true);
    }
  );

  await test(
    "Falsches Webhook-Geheimnis abgelehnt",
    () => {
      assert.throws(() =>
        verify(
          payload,
          sign(payload, {
            signingSecret: wrongSecret,
          })
        )
      );
    }
  );

  await test(
    "Manipulierter Ereignisinhalt abgelehnt",
    () => {
      const modified = payload.replace(
        "sub_100001",
        "sub_999999"
      );

      assert.throws(() =>
        verify(modified, sign(payload))
      );
    }
  );

  await test(
    "Nachtraeglicher Zeilenumbruch abgelehnt",
    () => {
      assert.throws(() =>
        verify(payload + "\n", sign(payload))
      );
    }
  );

  await test(
    "Fehlende Signatur abgelehnt",
    () => {
      assert.throws(() =>
        verify(payload, "")
      );
    }
  );

  await test(
    "Ungueltiges Signaturformat abgelehnt",
    () => {
      assert.throws(() =>
        verify(payload, "invalid")
      );
    }
  );

  await test(
    "Abgelaufene Signatur abgelehnt",
    () => {
      assert.throws(() =>
        verify(
          payload,
          sign(payload, {
            timestamp: now - 600,
          })
        )
      );
    }
  );

  await test(
    "Aktuelle Signatur innerhalb Toleranz akzeptiert",
    () => {
      const result = verify(
        payload,
        sign(payload, {
          timestamp: now - 60,
        })
      );

      assert.equal(result.id, event.id);
    }
  );

  await test(
    "Korrekt signiertes Testmodus-Ereignis abgelehnt",
    () => {
      const testPayload = JSON.stringify({
        ...event,
        livemode: false,
      });

      assert.throws(() =>
        verify(
          testPayload,
          sign(testPayload)
        )
      );
    }
  );

  await test(
    "Ungueltiger JSON-Inhalt abgelehnt",
    () => {
      const invalid = "{invalid-json";

      assert.throws(() =>
        verify(invalid, sign(invalid))
      );
    }
  );

  await test(
    "Mehrere Signaturen mit gueltiger Signatur akzeptiert",
    () => {
      const signature =
        sign(payload) +
        ",v1=" +
        "0".repeat(64);

      const result = verify(
        payload,
        signature
      );

      assert.equal(result.id, event.id);
    }
  );

  await test(
    "UTF8-Ereignisinhalt korrekt verifiziert",
    () => {
      const unicodePayload = JSON.stringify({
        ...event,

        description:
          "Marktblatt \u2013 Pr\u00fcfung",
      });

      const result = verify(
        unicodePayload,
        sign(unicodePayload)
      );

      assert.equal(
        result.description,
        "Marktblatt \u2013 Pr\u00fcfung"
      );
    }
  );

  console.log("");
  console.log(
    `Alle ${passed} kryptografischen Stripe-Signaturpruefungen bestanden.`
  );

} finally {
  if (previousSecret === undefined) {
    delete process.env.STRIPE_WEBHOOK_SECRET;
  } else {
    process.env.STRIPE_WEBHOOK_SECRET =
      previousSecret;
  }

  if (previousKey === undefined) {
    delete process.env.STRIPE_SECRET_KEY;
  } else {
    process.env.STRIPE_SECRET_KEY =
      previousKey;
  }
}
