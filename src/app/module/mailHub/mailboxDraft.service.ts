import sanitizeHtml from "sanitize-html";
import status from "http-status";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";
import { decodeOutgoingAttachments } from "./mailboxAttachment";
import type { SaveMailboxDraftInput } from "./mailbox.validation";

const draftSelect = {
    id: true,
    organizationId: true,
    mailboxId: true,
    to: true,
    cc: true,
    bcc: true,
    subject: true,
    bodyHtml: true,
    bodyText: true,
    createdAt: true,
    updatedAt: true,
    attachments: {
        select: {
            id: true,
            filename: true,
            contentType: true,
            content: true,
            size: true,
        },
        orderBy: { createdAt: "asc" as const },
    },
} satisfies Prisma.MailboxDraftSelect;

const draftListSelect = {
    id: true,
    organizationId: true,
    mailboxId: true,
    to: true,
    cc: true,
    bcc: true,
    subject: true,
    bodyHtml: true,
    bodyText: true,
    createdAt: true,
    updatedAt: true,
    attachments: {
        select: {
            id: true,
            filename: true,
            contentType: true,
            size: true,
        },
        orderBy: { createdAt: "asc" as const },
    },
} satisfies Prisma.MailboxDraftSelect;

type MailboxDraftRecord = Prisma.MailboxDraftGetPayload<{ select: typeof draftSelect }>;

type PreparedMailboxDraft = {
    to: string[];
    cc: string[];
    bcc: string[];
    subject: string;
    bodyHtml: string;
    bodyText: string;
    attachments?: Array<{
        filename: string;
        contentType: string;
        content: Uint8Array<ArrayBuffer>;
        size: number;
    }>;
};
type PreparedNewMailboxDraft = Omit<PreparedMailboxDraft, "attachments"> & {
    attachments: NonNullable<PreparedMailboxDraft["attachments"]>;
};

interface MailboxDraftRepository {
    list(organizationId: string, mailboxId: string): Promise<Array<Prisma.MailboxDraftGetPayload<{ select: typeof draftListSelect }>>>;
    find(organizationId: string, mailboxId: string, draftId: string): Promise<MailboxDraftRecord | null>;
    create(organizationId: string, mailboxId: string, values: PreparedMailboxDraft): Promise<MailboxDraftRecord>;
    update(
        organizationId: string,
        mailboxId: string,
        draftId: string,
        values: PreparedMailboxDraft,
    ): Promise<MailboxDraftRecord | null>;
    delete(organizationId: string, mailboxId: string, draftId: string): Promise<boolean>;
}

function notFound(): AppError {
    return new AppError(status.NOT_FOUND, "Saved draft not found.");
}

function prepareDraft(
    input: SaveMailboxDraftInput & { attachments: NonNullable<SaveMailboxDraftInput["attachments"]> },
): PreparedNewMailboxDraft;
function prepareDraft(input: SaveMailboxDraftInput): PreparedMailboxDraft;
function prepareDraft(input: SaveMailboxDraftInput): PreparedMailboxDraft {
    const attachments = input.attachments === undefined
        ? undefined
        : decodeOutgoingAttachments(input.attachments);
    return {
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject,
        bodyHtml: input.html ? sanitizeHtml(input.html) : "",
        bodyText: input.text,
        ...(attachments === undefined ? {} : { attachments: attachments.map((attachment) => ({
            filename: attachment.filename,
            contentType: attachment.contentType,
            content: Uint8Array.from(attachment.content),
            size: attachment.content.length,
        })) }),
    };
}

function serializeDraft(draft: MailboxDraftRecord, includeAttachmentBytes: boolean) {
    return {
        id: draft.id,
        organizationId: draft.organizationId,
        mailboxId: draft.mailboxId,
        to: draft.to,
        cc: draft.cc,
        bcc: draft.bcc,
        subject: draft.subject,
        html: draft.bodyHtml,
        text: draft.bodyText,
        createdAt: draft.createdAt,
        updatedAt: draft.updatedAt,
        attachments: draft.attachments.map((attachment) => ({
            id: attachment.id,
            filename: attachment.filename,
            contentType: attachment.contentType,
            size: attachment.size,
            ...(includeAttachmentBytes ? { contentBase64: Buffer.from(attachment.content).toString("base64") } : {}),
        })),
    };
}

export function createMailboxDraftService(repository: MailboxDraftRepository) {
    return {
        async list(organizationId: string, mailboxId: string) {
            const drafts = await repository.list(organizationId, mailboxId);
            return drafts.map((draft) => ({
                id: draft.id,
                organizationId: draft.organizationId,
                mailboxId: draft.mailboxId,
                to: draft.to,
                cc: draft.cc,
                bcc: draft.bcc,
                subject: draft.subject,
                html: draft.bodyHtml,
                text: draft.bodyText,
                createdAt: draft.createdAt,
                updatedAt: draft.updatedAt,
                attachments: draft.attachments,
            }));
        },

        async get(organizationId: string, mailboxId: string, draftId: string) {
            const draft = await repository.find(organizationId, mailboxId, draftId);
            if (!draft) throw notFound();
            return serializeDraft(draft, true);
        },

        async create(organizationId: string, mailboxId: string, input: SaveMailboxDraftInput) {
            const draft = await repository.create(
                organizationId,
                mailboxId,
                prepareDraft({ ...input, attachments: input.attachments ?? [] }),
            );
            return serializeDraft(draft, false);
        },

        async update(
            organizationId: string,
            mailboxId: string,
            draftId: string,
            input: SaveMailboxDraftInput,
        ) {
            const draft = await repository.update(
                organizationId,
                mailboxId,
                draftId,
                prepareDraft(input),
            );
            if (!draft) throw notFound();
            return serializeDraft(draft, false);
        },

        async delete(organizationId: string, mailboxId: string, draftId: string) {
            if (!await repository.delete(organizationId, mailboxId, draftId)) throw notFound();
        },
    };
}

const prismaMailboxDraftRepository: MailboxDraftRepository = {
    list(organizationId, mailboxId) {
        return prisma.mailboxDraft.findMany({
            where: { organizationId, mailboxId },
            select: draftListSelect,
            orderBy: { updatedAt: "desc" },
        });
    },
    find(organizationId, mailboxId, draftId) {
        return prisma.mailboxDraft.findFirst({
            where: { id: draftId, organizationId, mailboxId },
            select: draftSelect,
        });
    },
    create(organizationId, mailboxId, values) {
        return prisma.mailboxDraft.create({
            data: {
                organizationId,
                mailboxId,
                to: values.to,
                cc: values.cc,
                bcc: values.bcc,
                subject: values.subject,
                bodyHtml: values.bodyHtml,
                bodyText: values.bodyText,
                attachments: { create: values.attachments },
            },
            select: draftSelect,
        });
    },
    update(organizationId, mailboxId, draftId, values) {
        return prisma.$transaction(async (transaction) => {
            const updated = await transaction.mailboxDraft.updateMany({
                where: { id: draftId, organizationId, mailboxId },
                data: {
                    to: values.to,
                    cc: values.cc,
                    bcc: values.bcc,
                    subject: values.subject,
                    bodyHtml: values.bodyHtml,
                    bodyText: values.bodyText,
                },
            });
            if (updated.count !== 1) return null;
            if (values.attachments !== undefined) {
                await transaction.mailboxDraftAttachment.deleteMany({ where: { draftId } });
                if (values.attachments.length > 0) {
                    await transaction.mailboxDraftAttachment.createMany({
                        data: values.attachments.map((attachment) => ({ ...attachment, draftId })),
                    });
                }
            }
            return transaction.mailboxDraft.findFirst({
                where: { id: draftId, organizationId, mailboxId },
                select: draftSelect,
            });
        });
    },
    async delete(organizationId, mailboxId, draftId) {
        const deleted = await prisma.mailboxDraft.deleteMany({
            where: { id: draftId, organizationId, mailboxId },
        });
        return deleted.count === 1;
    },
};

export const MailboxDraftService = createMailboxDraftService(prismaMailboxDraftRepository);
