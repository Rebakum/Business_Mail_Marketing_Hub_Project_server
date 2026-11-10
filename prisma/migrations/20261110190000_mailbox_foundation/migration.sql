-- CreateEnum
CREATE TYPE "MailboxConnectionStatus" AS ENUM ('UNCONFIGURED', 'CONNECTED', 'AUTH_FAILED', 'DISCONNECTED', 'ERROR');

-- CreateEnum
CREATE TYPE "MailboxSyncStatus" AS ENUM ('IDLE', 'SYNCING', 'SYNCED', 'ERROR');

-- CreateTable
CREATE TABLE "mailbox" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "connectionConfig" JSONB NOT NULL,
    "credentialCiphertext" BYTEA,
    "credentialNonce" BYTEA,
    "credentialAuthTag" BYTEA,
    "credentialKeyVersion" TEXT,
    "connectionStatus" "MailboxConnectionStatus" NOT NULL DEFAULT 'UNCONFIGURED',
    "syncStatus" "MailboxSyncStatus" NOT NULL DEFAULT 'IDLE',
    "lastVerifiedAt" TIMESTAMP(3),
    "lastSyncAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mailbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "mailbox_credential_envelope_check" CHECK (
        (
            "credentialCiphertext" IS NULL
            AND "credentialNonce" IS NULL
            AND "credentialAuthTag" IS NULL
            AND "credentialKeyVersion" IS NULL
        )
        OR
        (
            "credentialCiphertext" IS NOT NULL
            AND "credentialNonce" IS NOT NULL
            AND "credentialAuthTag" IS NOT NULL
            AND "credentialKeyVersion" IS NOT NULL
        )
    )
);

-- CreateIndex
CREATE INDEX "mailbox_organizationId_connectionStatus_idx" ON "mailbox"("organizationId", "connectionStatus");

-- CreateIndex
CREATE INDEX "mailbox_organizationId_syncStatus_idx" ON "mailbox"("organizationId", "syncStatus");

-- CreateIndex
CREATE UNIQUE INDEX "mailbox_organizationId_email_key" ON "mailbox"("organizationId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "mailbox_id_organizationId_key" ON "mailbox"("id", "organizationId");

-- AddForeignKey
ALTER TABLE "mailbox" ADD CONSTRAINT "mailbox_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mailbox" ADD CONSTRAINT "mailbox_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
