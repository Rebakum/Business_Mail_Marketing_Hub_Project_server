ALTER TABLE "contact"
ADD COLUMN "emailVerifiedAt" TIMESTAMP(3);

CREATE TABLE "contact_email_verification" (
    "id" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "contact_email_verification_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "contact_email_verification_tokenHash_key"
ON "contact_email_verification"("tokenHash");

CREATE INDEX "contact_email_verification_contactId_createdAt_idx"
ON "contact_email_verification"("contactId", "createdAt");

ALTER TABLE "contact_email_verification"
ADD CONSTRAINT "contact_email_verification_contactId_fkey"
FOREIGN KEY ("contactId") REFERENCES "contact"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "contact_email_verification_policy" (
    "id" TEXT NOT NULL,
    "requiredFrom" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contact_email_verification_policy_pkey" PRIMARY KEY ("id")
);
