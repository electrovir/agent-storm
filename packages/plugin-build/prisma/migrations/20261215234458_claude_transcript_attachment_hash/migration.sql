/*
  Warnings:

  - A unique constraint covering the columns `[contentHash]` on the table `ClaudeTranscriptAttachment` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "ClaudeTranscriptAttachment_content_key";

-- AlterTable
ALTER TABLE "ClaudeTranscriptAttachment" ADD COLUMN "contentHash" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "ClaudeTranscriptAttachment_contentHash_key" ON "ClaudeTranscriptAttachment"("contentHash");
