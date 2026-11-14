CREATE TABLE "mail_hub_settings" (
    "organizationId" TEXT NOT NULL,
    "dailySendLimit" INTEGER,
    "ratePerMinute" INTEGER,
    "defaultMailboxId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "mail_hub_settings_pkey" PRIMARY KEY ("organizationId"),
    CONSTRAINT "mail_hub_settings_dailySendLimit_check"
        CHECK ("dailySendLimit" IS NULL OR ("dailySendLimit" >= 1 AND "dailySendLimit" <= 1000000)),
    CONSTRAINT "mail_hub_settings_ratePerMinute_check"
        CHECK ("ratePerMinute" IS NULL OR ("ratePerMinute" >= 1 AND "ratePerMinute" <= 600)),
    CONSTRAINT "mail_hub_settings_organizationId_fkey"
        FOREIGN KEY ("organizationId") REFERENCES "organization"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);
