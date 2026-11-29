-- CreateTable
CREATE TABLE "ModelPriceChange" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "model" TEXT NOT NULL,
    "effectiveAt" REAL NOT NULL,
    "input" REAL NOT NULL,
    "output" REAL NOT NULL,
    "cacheRead" REAL NOT NULL,
    "cacheWrite" REAL NOT NULL
);

-- CreateTable
CREATE TABLE "PlanOverageSpend" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "provider" TEXT NOT NULL,
    "recordedAt" REAL NOT NULL,
    "spentUsd" REAL NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "ModelPriceChange_model_effectiveAt_key" ON "ModelPriceChange"("model", "effectiveAt");

-- CreateIndex
CREATE UNIQUE INDEX "PlanOverageSpend_provider_key" ON "PlanOverageSpend"("provider");
