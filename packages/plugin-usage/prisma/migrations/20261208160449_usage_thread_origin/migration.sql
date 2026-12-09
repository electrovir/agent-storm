/*
  Warnings:

  - You are about to drop the column `source` on the `UsageRecord` table. All the data in the column will be lost.

*/
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_UsageRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dedupeKey" TEXT NOT NULL,
    "occurredAt" REAL NOT NULL,
    "day" TEXT NOT NULL,
    "origin" TEXT,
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
INSERT INTO "new_UsageRecord" ("authMethod", "authMethodKey", "cacheReadTokens", "cacheWriteTokens", "costUsd", "createdAt", "day", "dedupeKey", "folder", "id", "inputTokens", "isCostEstimated", "isPlanCovered", "label", "model", "occurredAt", "outputTokens", "prUrl", "provider", "reasoningTokens", "repoPath", "speed", "threadId", "updatedAt") SELECT "authMethod", "authMethodKey", "cacheReadTokens", "cacheWriteTokens", "costUsd", "createdAt", "day", "dedupeKey", "folder", "id", "inputTokens", "isCostEstimated", "isPlanCovered", "label", "model", "occurredAt", "outputTokens", "prUrl", "provider", "reasoningTokens", "repoPath", "speed", "threadId", "updatedAt" FROM "UsageRecord";
DROP TABLE "UsageRecord";
ALTER TABLE "new_UsageRecord" RENAME TO "UsageRecord";
CREATE UNIQUE INDEX "UsageRecord_dedupeKey_key" ON "UsageRecord"("dedupeKey");
CREATE INDEX "UsageRecord_usage_totals_idx" ON "UsageRecord"("day", "authMethodKey", "origin", "provider", "model", "speed", "repoPath", "folder", "threadId", "prUrl", "isCostEstimated", "isPlanCovered", "label", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd");
CREATE INDEX "UsageRecord_costUsd_idx" ON "UsageRecord"("costUsd");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
