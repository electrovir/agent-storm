-- DropIndex
DROP INDEX "UsageRecord_usage_totals_idx";

-- CreateIndex
CREATE INDEX "UsageRecord_usage_totals_idx" ON "UsageRecord"("day", "origin", "provider", "model", "speed", "authMethodKey", "repoPath", "folder", "threadId", "prUrl", "isPlanCovered", "isCostEstimated", "label", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd");
