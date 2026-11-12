ALTER TYPE "RecipientStatus" ADD VALUE IF NOT EXISTS 'QUEUED';
ALTER TYPE "RecipientStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "RecipientStatus" ADD VALUE IF NOT EXISTS 'RETRYING';
ALTER TYPE "RecipientStatus" ADD VALUE IF NOT EXISTS 'FAILED';
ALTER TYPE "CampaignStatus" ADD VALUE IF NOT EXISTS 'QUEUED';

CREATE TYPE "ContactStatus" AS ENUM ('ACTIVE', 'UNSUBSCRIBED', 'SUPPRESSED', 'ARCHIVED');
CREATE TYPE "SuppressionReason" AS ENUM ('UNSUBSCRIBE', 'BOUNCE', 'COMPLAINT', 'MANUAL');
CREATE TYPE "CampaignOutboxType" AS ENUM ('DISPATCH_CAMPAIGN', 'SEND_RECIPIENT');
CREATE TYPE "CampaignOutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'PUBLISHED');

ALTER TABLE "contact"
    ADD COLUMN "status" "ContactStatus" NOT NULL DEFAULT 'ACTIVE',
    ADD COLUMN "marketingConsentAt" TIMESTAMP(3),
    ADD COLUMN "consentSource" TEXT;

ALTER TABLE "campaign"
    ADD COLUMN "mailboxId" TEXT;

ALTER TABLE "email_template"
    ADD COLUMN "bodyText" TEXT;

ALTER TABLE "campaign_recipient"
    ADD COLUMN "queuedAt" TIMESTAMP(3),
    ADD COLUMN "startedAt" TIMESTAMP(3),
    ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "lastErrorCode" TEXT,
    ADD COLUMN "providerMessageId" TEXT;

CREATE TABLE "contact_list" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "contact_list_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "contact_list_member" (
    "id" TEXT NOT NULL,
    "listId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "contact_list_member_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "campaign_list_selection" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "listId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "campaign_list_selection_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "suppression" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "contactId" TEXT,
    "email" TEXT NOT NULL,
    "reason" "SuppressionReason" NOT NULL,
    "source" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "suppression_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "unsubscribe_token" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "campaignRecipientId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenCiphertext" BYTEA NOT NULL,
    "tokenNonce" BYTEA NOT NULL,
    "tokenAuthTag" BYTEA NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "unsubscribe_token_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "campaign_outbox" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "type" "CampaignOutboxType" NOT NULL,
    "status" "CampaignOutboxStatus" NOT NULL DEFAULT 'PENDING',
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "campaign_outbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "contact_list_organizationId_name_key" ON "contact_list"("organizationId", "name");
CREATE INDEX "contact_list_organizationId_createdAt_idx" ON "contact_list"("organizationId", "createdAt");
CREATE UNIQUE INDEX "contact_list_member_listId_contactId_key" ON "contact_list_member"("listId", "contactId");
CREATE INDEX "contact_list_member_contactId_idx" ON "contact_list_member"("contactId");
CREATE UNIQUE INDEX "campaign_list_selection_campaignId_listId_key" ON "campaign_list_selection"("campaignId", "listId");
CREATE UNIQUE INDEX "suppression_organizationId_email_key" ON "suppression"("organizationId", "email");
CREATE INDEX "suppression_organizationId_reason_idx" ON "suppression"("organizationId", "reason");
CREATE UNIQUE INDEX "unsubscribe_token_campaignRecipientId_key" ON "unsubscribe_token"("campaignRecipientId");
CREATE UNIQUE INDEX "unsubscribe_token_tokenHash_key" ON "unsubscribe_token"("tokenHash");
CREATE INDEX "unsubscribe_token_organizationId_contactId_idx" ON "unsubscribe_token"("organizationId", "contactId");
CREATE UNIQUE INDEX "campaign_outbox_recipientId_key" ON "campaign_outbox"("recipientId");
CREATE UNIQUE INDEX "campaign_outbox_idempotencyKey_key" ON "campaign_outbox"("idempotencyKey");
CREATE INDEX "campaign_outbox_status_availableAt_idx" ON "campaign_outbox"("status", "availableAt");
CREATE INDEX "contact_organizationId_status_idx" ON "contact"("organizationId", "status");
CREATE INDEX "contact_organizationId_marketingConsentAt_idx" ON "contact"("organizationId", "marketingConsentAt");
CREATE INDEX "campaign_organizationId_status_scheduledAt_idx" ON "campaign"("organizationId", "status", "scheduledAt");
CREATE INDEX "campaign_recipient_status_queuedAt_idx" ON "campaign_recipient"("status", "queuedAt");

ALTER TABLE "campaign"
    ADD CONSTRAINT "campaign_mailboxId_fkey"
    FOREIGN KEY ("mailboxId") REFERENCES "mailbox"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "contact_list"
    ADD CONSTRAINT "contact_list_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "contact_list_member"
    ADD CONSTRAINT "contact_list_member_listId_fkey"
    FOREIGN KEY ("listId") REFERENCES "contact_list"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "contact_list_member_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "contact"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_list_selection"
    ADD CONSTRAINT "campaign_list_selection_campaignId_fkey"
    FOREIGN KEY ("campaignId") REFERENCES "campaign"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "campaign_list_selection_listId_fkey"
    FOREIGN KEY ("listId") REFERENCES "contact_list"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "suppression"
    ADD CONSTRAINT "suppression_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "suppression_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "contact"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "unsubscribe_token"
    ADD CONSTRAINT "unsubscribe_token_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "unsubscribe_token_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "contact"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "unsubscribe_token_campaignRecipientId_fkey"
    FOREIGN KEY ("campaignRecipientId") REFERENCES "campaign_recipient"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_outbox"
    ADD CONSTRAINT "campaign_outbox_campaignId_fkey"
    FOREIGN KEY ("campaignId") REFERENCES "campaign"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "campaign_outbox_recipientId_fkey"
    FOREIGN KEY ("recipientId") REFERENCES "campaign_recipient"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
