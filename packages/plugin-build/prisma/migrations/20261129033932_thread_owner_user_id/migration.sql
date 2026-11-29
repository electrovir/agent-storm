-- AlterTable
ALTER TABLE "Thread" ADD COLUMN "ownerUserId" TEXT;

-- CreateIndex
CREATE INDEX "Thread_ownerUserId_idx" ON "Thread"("ownerUserId");
