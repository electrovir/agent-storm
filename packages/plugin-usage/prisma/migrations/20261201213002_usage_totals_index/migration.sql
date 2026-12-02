-- DropIndex
DROP INDEX "UsageRecord_day_idx";

-- CreateIndex
CREATE INDEX "UsageRecord_usage_totals_idx" ON "UsageRecord"("day", "authMethodKey", "source", "provider", "model", "speed", "repoPath", "folder", "threadId", "prUrl", "isCostEstimated", "isPlanCovered", "label", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd");
