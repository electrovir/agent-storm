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
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "providerSessionId" TEXT,
    "hasUnreadReply" BOOLEAN NOT NULL DEFAULT false,
    "hasCustomTitle" BOOLEAN NOT NULL DEFAULT false,
    "isPriority" BOOLEAN NOT NULL DEFAULT false,
    "backgroundTaskCount" INTEGER NOT NULL DEFAULT 0,
    "origin" TEXT NOT NULL DEFAULT 'user',
    "prUrl" TEXT,
    "parentThreadId" TEXT,
    "pluginLaunch" TEXT,
    "authMethodId" TEXT,
    "processAuthKey" TEXT,
    "ownerUserId" TEXT,
    "keywords" TEXT NOT NULL DEFAULT ''
);
INSERT INTO "new_Thread" ("authMethodId", "backgroundTaskCount", "createdAt", "cwd", "deactivatedAt", "effort", "hasCustomTitle", "hasUnreadReply", "id", "isPriority", "keywords", "model", "origin", "ownerUserId", "parentThreadId", "pluginLaunch", "prUrl", "processAuthKey", "provider", "providerSessionId", "repoPath", "runtimeMode", "speedTier", "status", "title", "updatedAt", "worktreeBranch") SELECT "authMethodId", "backgroundTaskCount", "createdAt", "cwd", "deactivatedAt", "effort", "hasCustomTitle", "hasUnreadReply", "id", "isPriority", "keywords", "model", "origin", "ownerUserId", "parentThreadId", "pluginLaunch", "prUrl", "processAuthKey", "provider", "providerSessionId", "repoPath", "runtimeMode", "speedTier", "status", "title", "updatedAt", "worktreeBranch" FROM "Thread";
DROP TABLE "Thread";
ALTER TABLE "new_Thread" RENAME TO "Thread";
CREATE INDEX "Thread_deactivatedAt_updatedAt_idx" ON "Thread"("deactivatedAt", "updatedAt");
CREATE INDEX "Thread_ownerUserId_idx" ON "Thread"("ownerUserId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
