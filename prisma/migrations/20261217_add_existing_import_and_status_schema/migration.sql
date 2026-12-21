-- AlterTable
ALTER TABLE "MarketplaceProduct" ADD COLUMN     "lastShopifyStatus" TEXT,
ADD COLUMN     "lastShopifyStatusUpdatedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ShopImportJob" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "shopUrl" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "pendingSitemaps" JSONB,
    "visitedSitemaps" JSONB,
    "sitemapsChecked" INTEGER NOT NULL DEFAULT 0,
    "productsFound" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopImportJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShopImportProduct" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "productUrl" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShopImportProduct_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ShopImportJob_customerId_createdAt_idx" ON "ShopImportJob"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "ShopImportJob_status_expiresAt_idx" ON "ShopImportJob"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "ShopImportProduct_jobId_createdAt_idx" ON "ShopImportProduct"("jobId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ShopImportProduct_jobId_productUrl_key" ON "ShopImportProduct"("jobId", "productUrl");

-- AddForeignKey
ALTER TABLE "ShopImportProduct" ADD CONSTRAINT "ShopImportProduct_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ShopImportJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
