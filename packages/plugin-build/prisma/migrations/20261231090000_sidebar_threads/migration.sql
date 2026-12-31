-- CreateTable
CREATE TABLE "SidebarThread" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deactivatedAt" DATETIME,
    "repoPath" TEXT NOT NULL,
    "cwd" TEXT NOT NULL,
    "worktreeBranch" TEXT,
    "title" TEXT NOT NULL,
    "hasCustomTitle" BOOLEAN NOT NULL DEFAULT false,
    "isPriority" BOOLEAN NOT NULL DEFAULT false,
    "ownerUserId" TEXT,
    "keywords" TEXT NOT NULL DEFAULT ''
);

INSERT INTO "SidebarThread" (
    "id", "createdAt", "updatedAt", "deactivatedAt",
    "repoPath", "cwd", "worktreeBranch", "title", "hasCustomTitle",
    "isPriority", "ownerUserId", "keywords"
)
SELECT
    "id", "createdAt", "updatedAt", "deactivatedAt",
    "repoPath", "cwd", "worktreeBranch", "title", "hasCustomTitle",
    "isPriority", "ownerUserId", "keywords"
FROM "Thread"
WHERE "origin" IN ('user', 'selfImprove');

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Thread" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deactivatedAt" DATETIME,
    "repoPath" TEXT NOT NULL,
    "cwd" TEXT NOT NULL,
    "worktreeBranch" TEXT,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "effort" TEXT,
    "runtimeMode" TEXT NOT NULL DEFAULT 'fullAccess',
    "speedTier" TEXT,
    "isUltracodeEnabled" BOOLEAN NOT NULL DEFAULT false,
    "customProviderId" TEXT,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "providerSessionId" TEXT,
    "hasUnreadReply" BOOLEAN NOT NULL DEFAULT false,
    "hasCustomTitle" BOOLEAN NOT NULL DEFAULT false,
    "isPriority" BOOLEAN NOT NULL DEFAULT false,
    "backgroundTaskCount" INTEGER NOT NULL DEFAULT 0,
    "origin" TEXT NOT NULL DEFAULT 'user',
    "prUrl" TEXT,
    "sidebarThreadId" TEXT,
    "pluginLaunch" TEXT,
    "authMethodId" TEXT,
    "processAuthKey" TEXT,
    "ownerUserId" TEXT,
    "keywords" TEXT NOT NULL DEFAULT '',
    CONSTRAINT "Thread_sidebarThreadId_fkey" FOREIGN KEY ("sidebarThreadId") REFERENCES "SidebarThread" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Thread" (
    "authMethodId", "backgroundTaskCount", "createdAt", "customProviderId", "cwd",
    "deactivatedAt", "effort", "hasCustomTitle", "hasUnreadReply", "id", "isPriority",
    "isUltracodeEnabled", "keywords", "model", "origin", "ownerUserId", "pluginLaunch",
    "prUrl", "processAuthKey", "provider", "providerSessionId", "repoPath", "runtimeMode",
    "sidebarThreadId", "speedTier", "status", "title", "updatedAt", "worktreeBranch"
)
SELECT
    "authMethodId",
    "backgroundTaskCount",
    "createdAt",
    "customProviderId",
    "cwd",
    CASE
        WHEN "deactivatedAt" IS NOT NULL THEN "deactivatedAt"
        WHEN "origin" = 'sideChat' THEN (
            SELECT "SidebarThread"."deactivatedAt"
            FROM "SidebarThread"
            WHERE "SidebarThread"."id" = "Thread"."parentThreadId"
        )
        ELSE NULL
    END,
    "effort",
    CASE
        WHEN "origin" IN ('user', 'selfImprove') THEN true
        ELSE "hasCustomTitle"
    END,
    "hasUnreadReply",
    "id",
    "isPriority",
    "isUltracodeEnabled",
    "keywords",
    "model",
    CASE
        WHEN "origin" = 'sideChat' THEN 'user'
        ELSE "origin"
    END,
    "ownerUserId",
    "pluginLaunch",
    "prUrl",
    "processAuthKey",
    "provider",
    "providerSessionId",
    "repoPath",
    "runtimeMode",
    CASE
        WHEN "origin" IN ('user', 'selfImprove') THEN "id"
        WHEN "origin" = 'sideChat' AND "parentThreadId" IN (SELECT "id" FROM "SidebarThread") THEN "parentThreadId"
        ELSE NULL
    END,
    "speedTier",
    "status",
    CASE
        WHEN "origin" IN ('user', 'selfImprove') THEN 'AI Chat'
        ELSE "title"
    END,
    "updatedAt",
    "worktreeBranch"
FROM "Thread";
DROP TABLE "Thread";
ALTER TABLE "new_Thread" RENAME TO "Thread";
CREATE INDEX "Thread_deactivatedAt_updatedAt_idx" ON "Thread"("deactivatedAt", "updatedAt");
CREATE INDEX "Thread_ownerUserId_idx" ON "Thread"("ownerUserId");
CREATE INDEX "Thread_cwd_origin_deactivatedAt_createdAt_idx" ON "Thread"("cwd", "origin", "deactivatedAt", "createdAt" DESC);
CREATE INDEX "Thread_sidebarThreadId_deactivatedAt_idx" ON "Thread"("sidebarThreadId", "deactivatedAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "SidebarThread_deactivatedAt_updatedAt_idx" ON "SidebarThread"("deactivatedAt", "updatedAt");

-- CreateIndex
CREATE INDEX "SidebarThread_ownerUserId_idx" ON "SidebarThread"("ownerUserId");

-- CreateIndex
CREATE INDEX "SidebarThread_cwd_deactivatedAt_idx" ON "SidebarThread"("cwd", "deactivatedAt");
