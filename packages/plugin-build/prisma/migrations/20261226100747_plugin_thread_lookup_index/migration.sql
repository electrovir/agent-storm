-- CreateIndex
CREATE INDEX "Thread_cwd_origin_deactivatedAt_createdAt_idx" ON "Thread"("cwd", "origin", "deactivatedAt", "createdAt" DESC);
