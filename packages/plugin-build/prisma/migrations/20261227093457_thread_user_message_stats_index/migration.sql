-- CreateIndex
CREATE INDEX "ThreadItem_kind_threadId_createdAt_idx" ON "ThreadItem"("kind", "threadId", "createdAt") WHERE "kind" = 'userMessage';
