CREATE TABLE "mailbox_draft" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "mailboxId" TEXT NOT NULL,
    "to" TEXT[] NOT NULL,
    "cc" TEXT[] NOT NULL,
    "bcc" TEXT[] NOT NULL,
    "subject" TEXT NOT NULL DEFAULT '',
    "bodyHtml" TEXT NOT NULL DEFAULT '',
    "bodyText" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "mailbox_draft_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "mailbox_draft_attachment" (
    "id" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "content" BYTEA NOT NULL,
    "size" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "mailbox_draft_attachment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "mailbox_draft_organizationId_mailboxId_updatedAt_idx"
    ON "mailbox_draft"("organizationId", "mailboxId", "updatedAt");
CREATE INDEX "mailbox_draft_attachment_draftId_idx"
    ON "mailbox_draft_attachment"("draftId");

ALTER TABLE "mailbox_draft"
    ADD CONSTRAINT "mailbox_draft_mailboxId_organizationId_fkey"
    FOREIGN KEY ("mailboxId", "organizationId")
    REFERENCES "mailbox"("id", "organizationId")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mailbox_draft_attachment"
    ADD CONSTRAINT "mailbox_draft_attachment_draftId_fkey"
    FOREIGN KEY ("draftId")
    REFERENCES "mailbox_draft"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
