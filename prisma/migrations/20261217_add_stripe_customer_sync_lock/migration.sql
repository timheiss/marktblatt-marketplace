CREATE TABLE "StripeCustomerSyncLock" (
    "customerId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "processingToken" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StripeCustomerSyncLock_pkey"
        PRIMARY KEY ("customerId")
);

CREATE UNIQUE INDEX "StripeCustomerSyncLock_eventId_key"
    ON "StripeCustomerSyncLock"("eventId");

CREATE UNIQUE INDEX "StripeCustomerSyncLock_processingToken_key"
    ON "StripeCustomerSyncLock"("processingToken");

CREATE INDEX "StripeCustomerSyncLock_createdAt_idx"
    ON "StripeCustomerSyncLock"("createdAt");
