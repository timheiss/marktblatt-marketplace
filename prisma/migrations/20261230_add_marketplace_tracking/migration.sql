-- CreateTable
CREATE TABLE "MarketplaceProductStatistics" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "productViews" INTEGER NOT NULL DEFAULT 0,
    "outboundClicks" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketplaceProductStatistics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MarketplaceTrackingEvent" (
    "eventId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketplaceTrackingEvent_pkey" PRIMARY KEY ("eventId")
);

-- CreateIndex
CREATE INDEX "MarketplaceProductStatistics_customerId_date_idx" ON "MarketplaceProductStatistics"("customerId", "date");

-- CreateIndex
CREATE INDEX "MarketplaceProductStatistics_date_idx" ON "MarketplaceProductStatistics"("date");

-- CreateIndex
CREATE UNIQUE INDEX "MarketplaceProductStatistics_productId_date_key" ON "MarketplaceProductStatistics"("productId", "date");

-- CreateIndex
CREATE INDEX "MarketplaceTrackingEvent_expiresAt_idx" ON "MarketplaceTrackingEvent"("expiresAt");
