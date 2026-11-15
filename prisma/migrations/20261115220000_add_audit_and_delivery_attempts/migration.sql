CREATE TABLE "audit_log" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "ipAddress" VARCHAR(128),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "campaign_delivery_attempt" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "errorCode" TEXT,
    "providerResponseCode" TEXT,
    "providerMessage" VARCHAR(200),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "campaign_delivery_attempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "audit_log_organizationId_createdAt_idx" ON "audit_log"("organizationId", "createdAt");
CREATE INDEX "campaign_delivery_attempt_campaignId_createdAt_idx" ON "campaign_delivery_attempt"("campaignId", "createdAt");
CREATE INDEX "campaign_delivery_attempt_recipientId_attemptNumber_idx" ON "campaign_delivery_attempt"("recipientId", "attemptNumber");

ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actorUserId_fkey"
    FOREIGN KEY ("actorUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "campaign_delivery_attempt" ADD CONSTRAINT "campaign_delivery_attempt_campaignId_fkey"
    FOREIGN KEY ("campaignId") REFERENCES "campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "campaign_delivery_attempt" ADD CONSTRAINT "campaign_delivery_attempt_recipientId_fkey"
    FOREIGN KEY ("recipientId") REFERENCES "campaign_recipient"("id") ON DELETE CASCADE ON UPDATE CASCADE;
