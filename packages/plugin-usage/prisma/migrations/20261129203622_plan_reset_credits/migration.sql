-- CreateTable
CREATE TABLE "PlanResetCredits" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "authMethodKey" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "recordedAt" REAL NOT NULL,
    "availableCount" INTEGER NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "PlanResetCredits_authMethodKey_key" ON "PlanResetCredits"("authMethodKey");
