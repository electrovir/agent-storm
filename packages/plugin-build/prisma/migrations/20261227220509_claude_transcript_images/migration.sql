-- CreateTable
CREATE TABLE "ClaudeTranscriptImage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "data" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "_ClaudeTranscriptEntryToClaudeTranscriptImage" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,
    CONSTRAINT "_ClaudeTranscriptEntryToClaudeTranscriptImage_A_fkey" FOREIGN KEY ("A") REFERENCES "ClaudeTranscriptEntry" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "_ClaudeTranscriptEntryToClaudeTranscriptImage_B_fkey" FOREIGN KEY ("B") REFERENCES "ClaudeTranscriptImage" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- AlterTable
ALTER TABLE "ClaudeTranscriptEntry" ADD COLUMN "hasInlineImages" BOOLEAN NOT NULL DEFAULT false;

-- Marks every entry that may hold base64 data, so the build server's sweep moves it into "ClaudeTranscriptImage".
UPDATE "ClaudeTranscriptEntry" SET "hasInlineImages" = true WHERE instr("entry", '"base64"') > 0;

-- CreateIndex
CREATE INDEX "ClaudeTranscriptEntry_hasInlineImages_idx" ON "ClaudeTranscriptEntry"("hasInlineImages") WHERE "hasInlineImages" = true;

-- CreateIndex
CREATE UNIQUE INDEX "ClaudeTranscriptImage_contentHash_key" ON "ClaudeTranscriptImage"("contentHash");

-- CreateIndex
CREATE UNIQUE INDEX "_ClaudeTranscriptEntryToClaudeTranscriptImage_AB_unique" ON "_ClaudeTranscriptEntryToClaudeTranscriptImage"("A", "B");

-- CreateIndex
CREATE INDEX "_ClaudeTranscriptEntryToClaudeTranscriptImage_B_index" ON "_ClaudeTranscriptEntryToClaudeTranscriptImage"("B");
