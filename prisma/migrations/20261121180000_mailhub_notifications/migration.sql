ALTER TABLE "notification"
ADD COLUMN "organizationId" TEXT,
ADD COLUMN "type" TEXT NOT NULL DEFAULT 'GENERAL',
ADD COLUMN "resourceType" TEXT,
ADD COLUMN "resourceId" TEXT,
ADD COLUMN "dedupeKey" TEXT;

CREATE UNIQUE INDEX "notification_dedupeKey_key" ON "notification"("dedupeKey");
CREATE INDEX "notification_userId_createdAt_idx" ON "notification"("userId", "createdAt");
CREATE INDEX "notification_userId_isRead_createdAt_idx" ON "notification"("userId", "isRead", "createdAt");

ALTER TABLE "notification"
ADD CONSTRAINT "notification_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
