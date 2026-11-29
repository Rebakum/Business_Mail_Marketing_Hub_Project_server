CREATE TYPE "CampaignDeliveryStatus" AS ENUM (
    'UNKNOWN',
    'SMTP_ACCEPTED',
    'DELIVERED',
    'BOUNCED',
    'FAILED'
);

CREATE TYPE "CampaignDeliveryEventSource" AS ENUM (
    'SMTP',
    'WEBHOOK',
    'DSN',
    'IMAP'
);

CREATE TYPE "CampaignDeliveryEventType" AS ENUM (
    'SMTP_ACCEPTED',
    'DELIVERED',
    'BOUNCED',
    'FAILED',
    'UNKNOWN'
);

CREATE TYPE "CampaignBounceClass" AS ENUM (
    'HARD',
    'SOFT',
    'UNKNOWN'
);

CREATE UNIQUE INDEX "campaign_id_organizationId_key"
ON "campaign"("id", "organizationId");

ALTER TABLE "campaign_recipient"
ADD COLUMN "deliveryStatus" "CampaignDeliveryStatus" NOT NULL DEFAULT 'UNKNOWN',
ADD COLUMN "deliveryStatusAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "campaign_recipient_id_campaignId_key"
ON "campaign_recipient"("id", "campaignId");

UPDATE "campaign_recipient" AS recipient
SET
    "deliveryStatus" = CASE
        WHEN recipient."sentAt" IS NOT NULL THEN 'SMTP_ACCEPTED'::"CampaignDeliveryStatus"
        WHEN recipient."status" = 'FAILED' THEN 'FAILED'::"CampaignDeliveryStatus"
        ELSE 'UNKNOWN'::"CampaignDeliveryStatus"
    END,
    "deliveryStatusAt" = CASE
        WHEN recipient."sentAt" IS NOT NULL THEN recipient."sentAt"
        WHEN recipient."status" = 'FAILED' THEN (
            SELECT MAX(attempt."createdAt")
            FROM "campaign_delivery_attempt" AS attempt
            WHERE attempt."recipientId" = recipient."id"
        )
        ELSE NULL
    END;

CREATE TABLE "campaign_delivery_event" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "source" "CampaignDeliveryEventSource" NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "type" "CampaignDeliveryEventType" NOT NULL,
    "sourceVerified" BOOLEAN NOT NULL DEFAULT false,
    "providerEventId" TEXT,
    "messageId" TEXT,
    "providerMessageId" TEXT,
    "smtpCode" VARCHAR(16),
    "enhancedStatus" VARCHAR(16),
    "bounceClass" "CampaignBounceClass",
    "retryable" BOOLEAN,
    "diagnosticCode" VARCHAR(64),
    "diagnosticMessage" VARCHAR(200),
    "occurredAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_delivery_event_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "campaign_delivery_event_organizationId_sourceKey_dedupeKey_key"
ON "campaign_delivery_event"("organizationId", "sourceKey", "dedupeKey");

CREATE INDEX "campaign_delivery_event_organizationId_type_occurredAt_idx"
ON "campaign_delivery_event"("organizationId", "type", "occurredAt");

CREATE INDEX "campaign_delivery_event_campaignId_occurredAt_idx"
ON "campaign_delivery_event"("campaignId", "occurredAt");

CREATE INDEX "campaign_delivery_event_recipientId_occurredAt_idx"
ON "campaign_delivery_event"("recipientId", "occurredAt");

ALTER TABLE "campaign_delivery_event"
ADD CONSTRAINT "campaign_delivery_event_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_delivery_event"
ADD CONSTRAINT "campaign_delivery_event_campaignId_organizationId_fkey"
FOREIGN KEY ("campaignId", "organizationId") REFERENCES "campaign"("id", "organizationId")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_delivery_event"
ADD CONSTRAINT "campaign_delivery_event_recipientId_campaignId_fkey"
FOREIGN KEY ("recipientId", "campaignId") REFERENCES "campaign_recipient"("id", "campaignId")
ON DELETE CASCADE ON UPDATE CASCADE;
