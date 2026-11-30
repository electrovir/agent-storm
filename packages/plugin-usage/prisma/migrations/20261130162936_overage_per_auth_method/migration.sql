/* Every reading before this came from the provider's own login. */
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_PlanOverageSpend" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "provider" TEXT NOT NULL,
    "authMethodKey" TEXT NOT NULL,
    "recordedAt" REAL NOT NULL,
    "spentUsd" REAL NOT NULL
);
INSERT INTO "new_PlanOverageSpend" ("authMethodKey", "createdAt", "id", "provider", "recordedAt", "spentUsd", "updatedAt") SELECT 'login:' || "provider" || ':plan', "createdAt", "id", "provider", "recordedAt", "spentUsd", "updatedAt" FROM "PlanOverageSpend";
DROP TABLE "PlanOverageSpend";
ALTER TABLE "new_PlanOverageSpend" RENAME TO "PlanOverageSpend";
CREATE UNIQUE INDEX "PlanOverageSpend_authMethodKey_key" ON "PlanOverageSpend"("authMethodKey");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
