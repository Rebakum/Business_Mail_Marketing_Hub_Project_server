CREATE TYPE "CampaignTrackingEventType" AS ENUM ('OPEN', 'CLICK');

ALTER TABLE "campaign_recipient"
ADD COLUMN "trackingTokenHash" TEXT;

CREATE UNIQUE INDEX "campaign_recipient_trackingTokenHash_key"
ON "campaign_recipient"("trackingTokenHash");

CREATE TABLE "campaign_tracked_link" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "linkRef" TEXT NOT NULL,
    "originalUrl" TEXT NOT NULL,
    "urlHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_tracked_link_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "campaign_tracking_event" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "type" "CampaignTrackingEventType" NOT NULL,
    "linkRef" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "isSuspectedBot" BOOLEAN NOT NULL DEFAULT false,
    "userAgent" VARCHAR(256),

    CONSTRAINT "campaign_tracking_event_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "campaign_tracked_link_campaignId_urlHash_key"
ON "campaign_tracked_link"("campaignId", "urlHash");

CREATE UNIQUE INDEX "campaign_tracked_link_campaignId_linkRef_key"
ON "campaign_tracked_link"("campaignId", "linkRef");

CREATE INDEX "campaign_tracked_link_organizationId_campaignId_idx"
ON "campaign_tracked_link"("organizationId", "campaignId");

CREATE INDEX "campaign_tracking_event_organizationId_campaignId_type_occurredAt_idx"
ON "campaign_tracking_event"("organizationId", "campaignId", "type", "occurredAt");

CREATE INDEX "campaign_tracking_event_organizationId_campaignId_recipientId_type_idx"
ON "campaign_tracking_event"("organizationId", "campaignId", "recipientId", "type");

CREATE INDEX "campaign_tracking_event_organizationId_campaignId_linkRef_type_idx"
ON "campaign_tracking_event"("organizationId", "campaignId", "linkRef", "type");

ALTER TABLE "campaign_tracked_link"
ADD CONSTRAINT "campaign_tracked_link_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_tracked_link"
ADD CONSTRAINT "campaign_tracked_link_campaignId_fkey"
FOREIGN KEY ("campaignId") REFERENCES "campaign"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_tracking_event"
ADD CONSTRAINT "campaign_tracking_event_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_tracking_event"
ADD CONSTRAINT "campaign_tracking_event_campaignId_fkey"
FOREIGN KEY ("campaignId") REFERENCES "campaign"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_tracking_event"
ADD CONSTRAINT "campaign_tracking_event_recipientId_fkey"
FOREIGN KEY ("recipientId") REFERENCES "campaign_recipient"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
