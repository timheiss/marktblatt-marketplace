import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";

import {
  registerStripeWebhookEvent,
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  failStripeWebhookEvent,
} from "../app/services/stripe-webhook-events.server.js";

import {
  acquireStripeCustomerSyncLock,
  verifyStripeCustomerSyncLock,
  completeStripeEventAndReleaseLock,
  failStripeEventBeforeWriteAndReleaseLock,
} from "../app/services/stripe-customer-sync-lock.server.js";

const shop = "0yr6cb-b4.myshopify.com";

if (
  process.env.MARKTBLATT_POSTGRES_INTEGRATION !== "true" ||
  process.env.STRIPE_WEBHOOK_ENABLED === "true" ||
  process.env.STRIPE_CUSTOMER_TAG_WRITES_ENABLED === "true"
) {
  throw new Error("INTEGRATION_NOT_AUTHORIZED");
}

const url = new URL(process.env.DATABASE_URL);

assert.equal(
  url.hostname,
  "dpg-daltftm1egvs73fq4ts0-a.frankfurt-postgres.render.com"
);

assert.equal(url.pathname, "/marktblatt_cym5");

const db = new PrismaClient();

const runId = randomUUID().replaceAll("-", "");

const customerId =
  "gid://shopify/Customer/" +
  BigInt("0x" + randomBytes(16).toString("hex")).toString();

const eventIds = ["A", "B", "C", "D"].map(
  suffix => `evt_integration${runId}${suffix}`
);

const subscriptionIds = ["A", "B", "C", "D"].map(
  suffix => `sub_integration${runId}${suffix}`
);

const created = Math.floor(Date.now() / 1000);

let passed = 0;
let cleanupAllowed = false;

function ok(message) {
  passed++;
  console.log(`OK ${passed}: ${message}`);
}

function event(index) {
  return {
    id: eventIds[index],
    type: "customer.subscription.updated",
    livemode: true,
    created,
  };
}

function identity(index, processingToken) {
  return {
    shop,
    customerId,
    eventId: eventIds[index],
    stripeSubscriptionId: subscriptionIds[index],
    processingToken,
  };
}

async function readEvent(index) {
  return db.stripeWebhookEvent.findUnique({
    where: { eventId: eventIds[index] },
  });
}

async function readLock() {
  return db.stripeCustomerSyncLock.findUnique({
    where: { customerId },
  });
}

try {
  const target = await db.$queryRaw`
    SELECT current_database() AS database,
           current_schema() AS schema
  `;

  assert.equal(target[0].database, "marktblatt_cym5");
  assert.equal(target[0].schema, "public");

  ok("Produktive Zieldatenbank bestaetigt");

  const existing = await db.$transaction([
    db.stripeWebhookEvent.count({
      where: { eventId: { in: eventIds } },
    }),
    db.stripeCustomerSyncLock.count({
      where: {
        OR: [
          { customerId },
          { eventId: { in: eventIds } },
        ],
      },
    }),
  ]);

  assert.deepEqual(existing, [0, 0]);

  cleanupAllowed = true;

  console.log(`Integrationslauf: ${runId}`);

  ok("Kuenstliche Testidentitaeten eindeutig");

  for (let i = 0; i < eventIds.length; i++) {
    await registerStripeWebhookEvent(
      db,
      event(i),
      subscriptionIds[i]
    );
  }

  ok("Vier Ereignisse ueber Originalservice registriert");

  const duplicate = await registerStripeWebhookEvent(
    db,
    event(0),
    subscriptionIds[0]
  );

  assert.equal(duplicate.eventId, eventIds[0]);

  assert.equal(
    await db.stripeWebhookEvent.count({
      where: { eventId: eventIds[0] },
    }),
    1
  );

  ok("Doppelte Registrierung erzeugt kein zweites Ereignis");

  await assert.rejects(
    () => registerStripeWebhookEvent(
      db,
      event(0),
      subscriptionIds[1]
    ),
    /STRIPE_EVENT_CONFLICT/
  );

  ok("Widerspruechliche Registrierung abgelehnt");

  const claims = await Promise.allSettled([
    claimStripeWebhookEvent(db, eventIds[0]),
    claimStripeWebhookEvent(db, eventIds[0]),
  ]);

  console.log("");
  console.log("=== Diagnose: Parallele Ereignisreservierung ===");

  for (const [index, result] of claims.entries()) {
    if (result.status === "fulfilled") {
      console.log(
        `Reservierung ${index + 1}:`,
        JSON.stringify({
          status: result.status,
          tokenReceived: typeof result.value === "string",
          returnedNull: result.value === null,
        })
      );
    } else {
      console.log(
        `Reservierung ${index + 1}:`,
        JSON.stringify({
          status: result.status,
          errorCode: result.reason?.code ?? null,
          errorName: result.reason?.name ?? null,
        })
      );
    }
  }

  const diagnosticEvent = await readEvent(0);

  console.log(
    "Gespeichertes Ereignis:",
    JSON.stringify({
      status: diagnosticEvent?.status,
      attempts: diagnosticEvent?.attempts,
      tokenPresent:
        typeof diagnosticEvent?.processingToken === "string",
      customerBound:
        diagnosticEvent?.customerId !== null,
      matchingClaims: claims.filter(
        result =>
          result.status === "fulfilled" &&
          typeof result.value === "string" &&
          result.value === diagnosticEvent?.processingToken
      ).length,
    })
  );

  console.log("=== Ende Diagnose ===");
  console.log("");

  const successfulClaims = claims.filter(
    result =>
      result.status === "fulfilled" &&
      typeof result.value === "string"
  );

  assert.equal(successfulClaims.length, 1);

  for (const result of claims) {
    if (result.status === "rejected") {
      assert.equal(result.reason?.code, "P2034");
    }
  }

  const tokenA = successfulClaims[0].value;
  const storedA = await readEvent(0);

  assert.equal(storedA.processingToken, tokenA);
  assert.equal(storedA.attempts, 1);

  ok("Parallele Reservierung erlaubt genau einen Eigentuemer");

  const tokenB = await claimStripeWebhookEvent(
    db,
    eventIds[1]
  );

  assert.ok(tokenB);

  const identities = [
    identity(0, tokenA),
    identity(1, tokenB),
  ];

  const locks = await Promise.all(
    identities.map(value =>
      acquireStripeCustomerSyncLock(db, value)
    )
  );

  assert.equal(
    locks.filter(result => result.acquired === true).length,
    1
  );

  assert.equal(
    locks.filter(result => result.acquired === false).length,
    1
  );

  ok("Parallele Kundensperren erlauben genau einen Eigentuemer");

  const winnerIndex = locks.findIndex(
    result => result.acquired === true
  );

  const loserIndex = winnerIndex === 0 ? 1 : 0;

  const winner = identities[winnerIndex];
  const loser = identities[loserIndex];

  const losingEvent = await readEvent(loserIndex);

  assert.equal(losingEvent.customerId, null);
  assert.equal(losingEvent.status, "processing");
  assert.equal(
    losingEvent.processingToken,
    loser.processingToken
  );

  ok("Abgelehnte Kundensperre setzt Kundenbindung zurueck");

  assert.equal(
    await verifyStripeCustomerSyncLock(db, winner),
    true
  );

  assert.equal(
    await verifyStripeCustomerSyncLock(db, loser),
    false
  );

  ok("Sperre gehoert ausschliesslich dem Gewinner");

  await assert.rejects(
    () => completeStripeWebhookEvent(db, winner),
    /EVENT_COMPLETION_CONFLICT/
  );

  await assert.rejects(
    () => failStripeWebhookEvent(db, winner),
    /EVENT_FAILURE_CONFLICT/
  );

  assert.equal(
    await verifyStripeCustomerSyncLock(db, winner),
    true
  );

  ok("Allgemeine Abschlussfunktionen koennen Sperre nicht umgehen");

  await assert.rejects(
    () => completeStripeEventAndReleaseLock(db, {
      ...winner,
      processingToken: randomUUID(),
    }),
    /CUSTOMER_SYNC_LOCK_CONFLICT/
  );

  ok("Fremder Verarbeitungstoken blockiert Abschluss");

  const completed =
    await completeStripeEventAndReleaseLock(db, winner);

  assert.equal(completed.completed, true);
  assert.equal(completed.released, true);

  const finished = await readEvent(winnerIndex);

  assert.equal(finished.status, "processed");
  assert.equal(finished.processingToken, null);
  assert.ok(finished.processedAt instanceof Date);
  assert.equal(await readLock(), null);

  ok("Atomarer Abschluss und Sperrfreigabe erfolgreich");

  const secondLock =
    await acquireStripeCustomerSyncLock(db, loser);

  assert.equal(secondLock.acquired, true);

  ok("Naechstes Ereignis kann freigegebene Sperre erwerben");

  const failed =
    await failStripeEventBeforeWriteAndReleaseLock(
      db,
      {
        ...loser,
        errorCode: "SYNC_INCOMPLETE",
      }
    );

  assert.equal(failed.failed, true);
  assert.equal(failed.released, true);

  const failedEvent = await readEvent(loserIndex);

  assert.equal(failedEvent.status, "failed");
  assert.equal(failedEvent.customerId, null);
  assert.equal(failedEvent.processingToken, null);
  assert.equal(failedEvent.attempts, 1);
  assert.equal(await readLock(), null);

  ok("Atomare Fehlerfreigabe setzt Kundenbindung zurueck");

  assert.equal(
    await claimStripeWebhookEvent(
      db,
      loser.eventId
    ),
    null
  );

  ok("Wiederholung innerhalb der Wartezeit blockiert");

  const retryToken = await claimStripeWebhookEvent(
    db,
    loser.eventId,
    {
      now: failedEvent.updatedAt.getTime() + 300000,
    }
  );

  assert.ok(retryToken);
  assert.notEqual(retryToken, loser.processingToken);

  assert.equal(
    (await readEvent(loserIndex)).attempts,
    2
  );

  ok("Wiederholung nach Wartezeit mit neuem Token erlaubt");

  await failStripeWebhookEvent(db, {
    eventId: loser.eventId,
    processingToken: retryToken,
  });

  const tokenC = await claimStripeWebhookEvent(
    db,
    eventIds[2]
  );

  assert.ok(tokenC);

  await db.stripeCustomerSyncLock.create({
    data: {
      customerId,
      eventId: eventIds[2],
      processingToken: tokenC,
    },
  });

  await assert.rejects(
    () => completeStripeWebhookEvent(
      db,
      identity(2, tokenC)
    ),
    /EVENT_COMPLETION_CONFLICT/
  );

  await assert.rejects(
    () => failStripeWebhookEvent(
      db,
      identity(2, tokenC)
    ),
    /EVENT_FAILURE_CONFLICT/
  );

  assert.equal(
    (await readEvent(2)).status,
    "processing"
  );

  ok("Inkonsistente Restsperre blockiert allgemeine Freigabe");

  await db.stripeCustomerSyncLock.deleteMany({
    where: {
      customerId,
      eventId: eventIds[2],
      processingToken: tokenC,
    },
  });

  await completeStripeWebhookEvent(
    db,
    identity(2, tokenC)
  );

  const tokenD = await claimStripeWebhookEvent(
    db,
    eventIds[3]
  );

  assert.ok(tokenD);

  await completeStripeWebhookEvent(db, {
    eventId: eventIds[3],
    processingToken: tokenD,
  });

  assert.equal(
    (await readEvent(3)).status,
    "processed"
  );

  assert.equal(
    await claimStripeWebhookEvent(db, eventIds[3]),
    null
  );

  ok("Abgeschlossenes Ereignis kann nicht erneut reserviert werden");

} catch (error) {
  console.error(
    "INTEGRATION_FAILED:",
    error.code ?? error.name
  );

  if (error.code === "ERR_ASSERTION") {
    const location = String(error.stack ?? "")
      .split("\n")
      .find(line =>
        line.includes("postgres-stripe-integration.mjs:")
      );

    console.error(
      "Assertion position:",
      location ?? "UNKNOWN"
    );

    console.error(
      "Assertion operator:",
      error.operator ?? "UNKNOWN"
    );

    for (const field of ["actual", "expected"]) {
      const value = error[field];

      if (
        typeof value === "number" ||
        typeof value === "boolean" ||
        value === null ||
        (
          typeof value === "string" &&
          /^P\d{4}$/.test(value)
        )
      ) {
        console.error(field + ":", value);
      } else {
        console.error(
          field + " type:",
          typeof value
        );
      }
    }
  }

  process.exitCode = 1;

} finally {
  try {
    if (cleanupAllowed) {
      await db.$transaction([
        db.stripeCustomerSyncLock.deleteMany({
          where: {
            customerId,
            eventId: { in: eventIds },
          },
        }),
        db.stripeWebhookEvent.deleteMany({
          where: { eventId: { in: eventIds } },
        }),
      ]);

      const remaining = await db.$transaction([
        db.stripeCustomerSyncLock.count({
          where: { eventId: { in: eventIds } },
        }),
        db.stripeWebhookEvent.count({
          where: { eventId: { in: eventIds } },
        }),
      ]);

      assert.deepEqual(remaining, [0, 0]);

      ok("Alle eigenen Testdatensaetze vollstaendig entfernt");
    }
  } catch (error) {
    console.error(
      "CLEANUP_FAILED:",
      error.code ?? error.name
    );

    console.error("Integrationslauf:", runId);

    process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

if (!process.exitCode) {
  console.log("");
  console.log(
    `Alle ${passed} PostgreSQL-Servicepruefungen bestanden.`
  );
}
