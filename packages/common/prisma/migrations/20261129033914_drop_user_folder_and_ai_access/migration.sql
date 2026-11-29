/*
  Warnings:

  - You are about to drop the column `canUseAi` on the `User` table. All the data in the column will be lost.
  - You are about to drop the column `folder` on the `User` table. All the data in the column will be lost.

*/
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deactivatedAt" DATETIME,
    "username" TEXT NOT NULL,
    "normalizedUsername" TEXT NOT NULL,
    "password" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "sessionsResetAt" DATETIME
);
INSERT INTO "new_User" ("createdAt", "deactivatedAt", "id", "normalizedUsername", "password", "role", "sessionsResetAt", "updatedAt", "username") SELECT "createdAt", "deactivatedAt", "id", "normalizedUsername", "password", "role", "sessionsResetAt", "updatedAt", "username" FROM "User";
DROP TABLE "User";
ALTER TABLE "new_User" RENAME TO "User";
CREATE INDEX "User_normalizedUsername_idx" ON "User"("normalizedUsername");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
