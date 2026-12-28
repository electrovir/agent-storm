-- CreateTable
CREATE TABLE "ClaudeTranscriptAttachment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "content" TEXT NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "ClaudeTranscriptAttachment_content_key" ON "ClaudeTranscriptAttachment"("content");

-- Store each distinct attachment once.
INSERT INTO "ClaudeTranscriptAttachment" ("id", "content")
SELECT lower(hex(randomblob(16))), CASE WHEN "entry" -> '$.rendered' IS NULL THEN json_object('attachment', "entry" -> '$.attachment') ELSE json_object('attachment', "entry" -> '$.attachment', 'rendered', "entry" -> '$.rendered') END
FROM "ClaudeTranscriptEntry"
WHERE "entry" ->> '$.attachment' IS NOT NULL
ON CONFLICT DO NOTHING;

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ClaudeTranscriptEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sessionId" TEXT NOT NULL,
    "subpath" TEXT NOT NULL,
    "order" INTEGER NOT NULL,
    "uuid" TEXT,
    "entry" TEXT NOT NULL,
    "attachmentId" TEXT,
    CONSTRAINT "ClaudeTranscriptEntry_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "ClaudeTranscriptAttachment" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
-- Each entry with an attachment points to its stored copy instead of holding it.
INSERT INTO "new_ClaudeTranscriptEntry" ("createdAt", "entry", "id", "order", "sessionId", "subpath", "updatedAt", "uuid", "attachmentId")
SELECT "entryRow"."createdAt", CASE WHEN "attachment"."id" IS NULL THEN "entryRow"."entry" ELSE json_remove("entryRow"."entry", '$.attachment', '$.rendered') END, "entryRow"."id", "entryRow"."order", "entryRow"."sessionId", "entryRow"."subpath", "entryRow"."updatedAt", "entryRow"."uuid", "attachment"."id"
FROM "ClaudeTranscriptEntry" AS "entryRow"
LEFT JOIN "ClaudeTranscriptAttachment" AS "attachment"
    ON "entryRow"."entry" ->> '$.attachment' IS NOT NULL
    AND "attachment"."content" = CASE WHEN "entryRow"."entry" -> '$.rendered' IS NULL THEN json_object('attachment', "entryRow"."entry" -> '$.attachment') ELSE json_object('attachment', "entryRow"."entry" -> '$.attachment', 'rendered', "entryRow"."entry" -> '$.rendered') END;
DROP TABLE "ClaudeTranscriptEntry";
ALTER TABLE "new_ClaudeTranscriptEntry" RENAME TO "ClaudeTranscriptEntry";
CREATE INDEX "ClaudeTranscriptEntry_sessionId_subpath_order_idx" ON "ClaudeTranscriptEntry"("sessionId", "subpath", "order");
CREATE INDEX "ClaudeTranscriptEntry_attachmentId_idx" ON "ClaudeTranscriptEntry"("attachmentId");
CREATE UNIQUE INDEX "ClaudeTranscriptEntry_sessionId_subpath_uuid_key" ON "ClaudeTranscriptEntry"("sessionId", "subpath", "uuid");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
