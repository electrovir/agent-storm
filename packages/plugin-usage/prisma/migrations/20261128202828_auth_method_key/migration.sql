/* Everything recorded before this spent tokens through the provider's own login. */
-- CreateTable
CREATE TABLE "KnownAuthMethod" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "key" TEXT NOT NULL,
    "name" TEXT,
    "provider" TEXT NOT NULL,
    "authMethod" TEXT NOT NULL,
    "isHidden" BOOLEAN NOT NULL DEFAULT false
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_PlanLimitSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recordedAt" REAL NOT NULL,
    "provider" TEXT NOT NULL,
    "authMethodKey" TEXT NOT NULL,
    "windowId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "usedPercent" REAL NOT NULL,
    "resetsAt" REAL
);
INSERT INTO "new_PlanLimitSnapshot" ("authMethodKey", "createdAt", "id", "label", "provider", "recordedAt", "resetsAt", "updatedAt", "usedPercent", "windowId") SELECT 'login:' || "provider" || ':plan', "createdAt", "id", "label", "provider", "recordedAt", "resetsAt", "updatedAt", "usedPercent", "windowId" FROM "PlanLimitSnapshot";
DROP TABLE "PlanLimitSnapshot";
ALTER TABLE "new_PlanLimitSnapshot" RENAME TO "PlanLimitSnapshot";
CREATE INDEX "PlanLimitSnapshot_recordedAt_idx" ON "PlanLimitSnapshot"("recordedAt");
CREATE TABLE "new_UsageRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dedupeKey" TEXT NOT NULL,
    "occurredAt" REAL NOT NULL,
    "day" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "speed" TEXT NOT NULL DEFAULT 'standard',
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "cacheReadTokens" INTEGER NOT NULL,
    "cacheWriteTokens" INTEGER NOT NULL,
    "reasoningTokens" INTEGER NOT NULL,
    "costUsd" REAL,
    "isCostEstimated" BOOLEAN NOT NULL DEFAULT false,
    "isPlanCovered" BOOLEAN NOT NULL DEFAULT false,
    "authMethod" TEXT NOT NULL DEFAULT 'apiKey',
    "authMethodKey" TEXT NOT NULL,
    "repoPath" TEXT NOT NULL,
    "folder" TEXT NOT NULL,
    "threadId" TEXT,
    "prUrl" TEXT,
    "label" TEXT
);
INSERT INTO "new_UsageRecord" ("authMethodKey", "authMethod", "cacheReadTokens", "cacheWriteTokens", "costUsd", "createdAt", "day", "dedupeKey", "folder", "id", "inputTokens", "isCostEstimated", "isPlanCovered", "label", "model", "occurredAt", "outputTokens", "prUrl", "provider", "reasoningTokens", "repoPath", "source", "speed", "threadId", "updatedAt") SELECT 'login:' || "provider" || ':' || "authMethod", "authMethod", "cacheReadTokens", "cacheWriteTokens", "costUsd", "createdAt", "day", "dedupeKey", "folder", "id", "inputTokens", "isCostEstimated", "isPlanCovered", "label", "model", "occurredAt", "outputTokens", "prUrl", "provider", "reasoningTokens", "repoPath", "source", "speed", "threadId", "updatedAt" FROM "UsageRecord";
DROP TABLE "UsageRecord";
ALTER TABLE "new_UsageRecord" RENAME TO "UsageRecord";
CREATE UNIQUE INDEX "UsageRecord_dedupeKey_key" ON "UsageRecord"("dedupeKey");
CREATE INDEX "UsageRecord_day_idx" ON "UsageRecord"("day");
CREATE INDEX "UsageRecord_costUsd_idx" ON "UsageRecord"("costUsd");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "KnownAuthMethod_key_key" ON "KnownAuthMethod"("key");
