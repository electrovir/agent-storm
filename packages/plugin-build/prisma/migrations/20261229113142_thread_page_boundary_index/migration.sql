-- CreateIndex
CREATE INDEX "ThreadItem_userMessage_threadId_order_idx" ON "ThreadItem"("threadId", "order") WHERE "kind" = 'userMessage';
