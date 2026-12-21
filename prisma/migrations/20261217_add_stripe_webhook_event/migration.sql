-- CreateTable
CREATE TABLE "StripeWebhookEvent" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "stripeSubscriptionId" TEXT,
    "customerId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'received',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "processingToken" TEXT,
    "stripeCreatedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processingStartedAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StripeWebhookEvent_pkey"
        PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StripeWebhookEvent_eventId_key"
    ON "StripeWebhookEvent"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "StripeWebhookEvent_processingToken_key"
    ON "StripeWebhookEvent"("processingToken");

-- CreateIndex
CREATE INDEX "StripeWebhookEvent_status_receivedAt_idx"
    ON "StripeWebhookEvent"("status", "receivedAt");

-- CreateIndex
CREATE INDEX "StripeWebhookEvent_status_processingStartedAt_idx"
    ON "StripeWebhookEvent"("status", "processingStartedAt");

-- CreateIndex
CREATE INDEX "StripeWebhookEvent_customerId_idx"
    ON "StripeWebhookEvent"("customerId");

-- CreateIndex
CREATE INDEX "StripeWebhookEvent_stripeSubscriptionId_idx"
    ON "StripeWebhookEvent"("stripeSubscriptionId");
