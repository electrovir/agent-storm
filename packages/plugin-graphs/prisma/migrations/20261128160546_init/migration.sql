-- CreateTable
CREATE TABLE "KeyUsageBucket" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceId" TEXT NOT NULL,
    "apiKeyId" TEXT NOT NULL,
    "startAt" REAL NOT NULL,
    "endAt" REAL NOT NULL,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "cacheReadTokens" INTEGER NOT NULL,
    "cacheWriteTokens" INTEGER NOT NULL,
    "requests" INTEGER NOT NULL
);

-- CreateTable
CREATE TABLE "KeyCostBucket" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceId" TEXT NOT NULL,
    "apiKeyId" TEXT NOT NULL,
    "startAt" REAL NOT NULL,
    "endAt" REAL NOT NULL,
    "costUsd" REAL NOT NULL
);

-- CreateTable
CREATE TABLE "ApiKey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceId" TEXT NOT NULL,
    "apiKeyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "hint" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT false
);

-- CreateTable
CREATE TABLE "SourceSyncState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceId" TEXT NOT NULL,
    "syncedAt" REAL,
    "fullSyncStartedAt" REAL,
    "fullSyncedFrom" REAL,
    "dataRefreshedAt" REAL,
    "problem" TEXT
);

-- CreateIndex
CREATE INDEX "KeyUsageBucket_sourceId_startAt_idx" ON "KeyUsageBucket"("sourceId", "startAt");

-- CreateIndex
CREATE UNIQUE INDEX "KeyUsageBucket_sourceId_apiKeyId_startAt_key" ON "KeyUsageBucket"("sourceId", "apiKeyId", "startAt");

-- CreateIndex
CREATE INDEX "KeyCostBucket_sourceId_startAt_idx" ON "KeyCostBucket"("sourceId", "startAt");

-- CreateIndex
CREATE UNIQUE INDEX "KeyCostBucket_sourceId_apiKeyId_startAt_key" ON "KeyCostBucket"("sourceId", "apiKeyId", "startAt");

-- CreateIndex
CREATE UNIQUE INDEX "ApiKey_sourceId_apiKeyId_key" ON "ApiKey"("sourceId", "apiKeyId");

-- CreateIndex
CREATE UNIQUE INDEX "SourceSyncState_sourceId_key" ON "SourceSyncState"("sourceId");
