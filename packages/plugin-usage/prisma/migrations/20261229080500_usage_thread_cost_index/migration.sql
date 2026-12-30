-- CreateIndex
CREATE INDEX "UsageRecord_threadId_occurredAt_idx" ON "UsageRecord"("threadId", "occurredAt" DESC);
