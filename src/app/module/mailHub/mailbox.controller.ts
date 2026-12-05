import { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { catchAsync } from "@/app/shared/catchAsync";
import { sendResponse } from "@/app/utils/sendResponse";
import { MailboxService } from "./mailbox.service";
import {
    createMailboxSchema,
    mailboxFolderSchema,
    mailboxMessagesQuerySchema,
    mailboxUidSchema,
    mailboxAttachmentIndexSchema,
    mailboxBulkReadSchema,
    moveMailboxMessageSchema,
    mailboxReadSchema,
    saveMailboxDraftSchema,
    sendEmailSchema,
    updateMailboxSchema,
} from "./mailbox.validation";
import { MailboxImapService } from "./mailbox.imap.service";
import { MailboxEmailService } from "./mailbox.email.service";
import { MailboxDraftService } from "./mailboxDraft.service";
import { recordAudit } from "./auditLog";
import {
    completeDirectMailboxSend,
    releaseDirectMailboxSendReservation,
    reserveDirectMailboxSend,
} from "./mailHubUsage.service";
import { createWorkspaceNotification } from "./notification.service";
import { AuthService } from "../auth/auth.service";
import { usesCustomerMailHubLimits } from "./mailHubSendLimits";

function getPathId(value: string | string[] | undefined, fieldName: string): string {
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        throw new AppError(status.BAD_REQUEST, `${fieldName} is invalid.`);
    }
    return value;
}

async function notifyMailboxVerification(
    req: Request,
    organizationId: string,
    mailboxId: string,
    protocol: "IMAP" | "SMTP",
    succeeded: boolean,
): Promise<void> {
    const requestId = req.requestId ?? randomUUID();
    const base = `mailbox.${mailboxId}.${protocol.toLowerCase()}.${requestId}`;
    await createWorkspaceNotification({
        userId: req.user!.userId,
        organizationId,
        type: succeeded
            ? protocol === "IMAP" ? "IMAP_VERIFIED" : "SMTP_VERIFIED"
            : protocol === "IMAP" ? "IMAP_VERIFICATION_FAILED" : "SMTP_VERIFICATION_FAILED",
        dedupeKey: `${base}.verification`,
        resourceType: "mailbox",
        resourceId: mailboxId,
    });
    if (succeeded) {
        await createWorkspaceNotification({
            userId: req.user!.userId,
            organizationId,
            type: "MAILBOX_CONNECTED",
            dedupeKey: `${base}.connected`,
            resourceType: "mailbox",
            resourceId: mailboxId,
        });
    } else {
        await createWorkspaceNotification({
            userId: req.user!.userId,
            organizationId,
            type: "MAILBOX_CONNECTION_ERROR",
            dedupeKey: `${base}.connection-error`,
            resourceType: "mailbox",
            resourceId: mailboxId,
        });
    }
}

export const MailboxController = {
    listOrganizations: catchAsync(async (req: Request, res: Response) => {
        const user = req.user!;
        let result = await MailboxService.listOrganizations(user.userId);
        if (
            user.accountType === "STAFF" &&
            user.platformRole === "SUPER_ADMIN" &&
            result.length === 0
        ) {
            await AuthService.ensureSuperAdminPersonalWorkspace(user.userId);
            result = await MailboxService.listOrganizations(user.userId);
        }
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Organizations retrieved successfully.",
            result,
        });
    }),

    create: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = createMailboxSchema.parse(req.body);
        const result = await MailboxService.create(organizationId, req.user!.userId, input);
        recordAudit({
            organizationId,
            actorUserId: req.user?.userId,
            action: "mailbox.created",
            entityType: "mailbox",
            entityId: result.id,
            ipAddress: req.ip,
        });

        sendResponse(res, {
            httpStatusCode: status.CREATED,
            success: true,
            message: "Mailbox configuration created successfully.",
            result,
        });
    }),

    list: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const result = await MailboxService.list(organizationId);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox configurations retrieved successfully.",
            result,
        });
    }),

    get: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const result = await MailboxService.get(organizationId, mailboxId);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox configuration retrieved successfully.",
            result,
        });
    }),

    update: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const input = updateMailboxSchema.parse(req.body);
        const result = await MailboxService.update(organizationId, mailboxId, input);
        const hostChanged = input.connectionConfig !== undefined &&
            ["host", "imap", "smtp"].some((key) => key in input.connectionConfig!);
        recordAudit({
            organizationId,
            actorUserId: req.user?.userId,
            action: hostChanged ? "mailbox.host_changed" : "mailbox.updated",
            entityType: "mailbox",
            entityId: mailboxId,
            ipAddress: req.ip,
        });

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox configuration updated successfully.",
            result,
        });
    }),

    delete: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        await MailboxService.delete(organizationId, mailboxId);
        recordAudit({
            organizationId,
            actorUserId: req.user?.userId,
            action: "mailbox.deleted",
            entityType: "mailbox",
            entityId: mailboxId,
            ipAddress: req.ip,
        });

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox configuration deleted successfully.",
            result: null,
        });
    }),

    testConnection: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        let result;
        try {
            result = await MailboxImapService.testConnection(organizationId, mailboxId);
        } catch (error) {
            await notifyMailboxVerification(req, organizationId, mailboxId, "IMAP", false);
            recordAudit({
                organizationId,
                actorUserId: req.user?.userId,
                action: "mailbox.verify_failed",
                entityType: "mailbox",
                entityId: mailboxId,
                ipAddress: req.ip,
            });
            throw error;
        }
        await notifyMailboxVerification(req, organizationId, mailboxId, "IMAP", true);
        recordAudit({
            organizationId,
            actorUserId: req.user?.userId,
            action: "mailbox.verified",
            entityType: "mailbox",
            entityId: mailboxId,
            ipAddress: req.ip,
        });

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox connection verified successfully.",
            result,
        });
    }),

    listFolders: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const result = await MailboxImapService.listFolders(organizationId, mailboxId);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox folders retrieved successfully.",
            result,
        });
    }),

    getCounts: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const result = await MailboxImapService.getCounts(organizationId, mailboxId);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox message counts retrieved successfully.",
            result,
        });
    }),

    listMessages: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const query = mailboxMessagesQuerySchema.parse(req.query);
        const result = await MailboxImapService.listMessages(
            organizationId,
            mailboxId,
            folder,
            query.limit,
            query.cursor,
            query.q,
        );

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox messages retrieved successfully.",
            result,
        });
    }),

    getMessage: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const uid = mailboxUidSchema.parse(req.params.uid);
        const query = mailboxReadSchema.parse(req.query);
        const result = await MailboxImapService.getMessage(
            organizationId,
            mailboxId,
            folder,
            uid,
            query.uidValidity,
        );

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox message retrieved successfully.",
            result,
        });
    }),

    getMessageAttachment: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const uid = mailboxUidSchema.parse(req.params.uid);
        const attachmentIndex = mailboxAttachmentIndexSchema.parse(req.params.attachmentIndex);
        const query = mailboxReadSchema.parse(req.query);
        const attachment = await MailboxImapService.getMessageAttachment(
            organizationId,
            mailboxId,
            folder,
            uid,
            attachmentIndex,
            query.uidValidity,
        );
        const fallbackFilename = attachment.filename
            .replace(/[^\x20-\x7e]/g, "_")
            .replace(/["\\]/g, "_");
        const encodedFilename = encodeURIComponent(attachment.filename).replace(
            /['()*]/g,
            (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
        );

        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", attachment.content.length);
        res.setHeader(
            "Content-Disposition",
            `attachment; filename="${fallbackFilename}"; filename*=UTF-8''${encodedFilename}`,
        );
        res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.status(status.OK).send(attachment.content);
    }),

    markRead: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const uid = mailboxUidSchema.parse(req.params.uid);
        const input = mailboxReadSchema.parse(req.body);
        const result = await MailboxImapService.setMessageRead(
            organizationId,
            mailboxId,
            folder,
            uid,
            true,
            input.uidValidity,
        );

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox message marked as read.",
            result,
        });
    }),

    markUnread: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const uid = mailboxUidSchema.parse(req.params.uid);
        const input = mailboxReadSchema.parse(req.body);
        const result = await MailboxImapService.setMessageRead(
            organizationId,
            mailboxId,
            folder,
            uid,
            false,
            input.uidValidity,
        );

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox message marked as unread.",
            result,
        });
    }),

    markManyRead: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const input = mailboxBulkReadSchema.parse(req.body);
        const result = await MailboxImapService.setMessagesRead(
            organizationId,
            mailboxId,
            folder,
            input.uids,
            true,
            input.uidValidity,
        );
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox messages marked as read.",
            result,
        });
    }),

    markManyUnread: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const input = mailboxBulkReadSchema.parse(req.body);
        const result = await MailboxImapService.setMessagesRead(
            organizationId,
            mailboxId,
            folder,
            input.uids,
            false,
            input.uidValidity,
        );
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox messages marked as unread.",
            result,
        });
    }),

    deleteMessage: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const uid = mailboxUidSchema.parse(req.params.uid);
        const result = await MailboxImapService.deleteMessage(organizationId, mailboxId, folder, uid);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox message deleted.",
            result,
        });
    }),

    moveMessage: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const folder = mailboxFolderSchema.parse(req.params.folder);
        const uid = mailboxUidSchema.parse(req.params.uid);
        const input = moveMailboxMessageSchema.parse(req.body);
        const result = await MailboxImapService.moveMessage(
            organizationId,
            mailboxId,
            folder,
            uid,
            input.destination,
        );

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox message moved successfully.",
            result,
        });
    }),

    testSmtpConnection: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        let result;
        try {
            result = await MailboxEmailService.verifyConnection(organizationId, mailboxId);
        } catch (error) {
            await notifyMailboxVerification(req, organizationId, mailboxId, "SMTP", false);
            recordAudit({
                organizationId,
                actorUserId: req.user?.userId,
                action: "mailbox.smtp_verify_failed",
                entityType: "mailbox",
                entityId: mailboxId,
                ipAddress: req.ip,
            });
            throw error;
        }
        await notifyMailboxVerification(req, organizationId, mailboxId, "SMTP", true);
        recordAudit({
            organizationId,
            actorUserId: req.user?.userId,
            action: "mailbox.smtp_verified",
            entityType: "mailbox",
            entityId: mailboxId,
            ipAddress: req.ip,
        });

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "SMTP connection verified successfully.",
            result,
        });
    }),

    sendEmail: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const input = sendEmailSchema.parse(req.body);
        const user = req.user!;
        const reservation = usesCustomerMailHubLimits(user)
            ? await reserveDirectMailboxSend(user.userId, organizationId, mailboxId)
            : null;
        let result;
        try {
            result = await MailboxEmailService.send(organizationId, mailboxId, input);
        } catch (error) {
            await createWorkspaceNotification({
                userId: user.userId,
                organizationId,
                type: "EMAIL_SEND_FAILED",
                dedupeKey: `mailbox.email.failed.${mailboxId}.${req.requestId ?? randomUUID()}`,
                resourceType: "sent",
            });
            if (reservation) {
                try {
                    await releaseDirectMailboxSendReservation(
                        reservation.reservationId,
                        user.userId,
                        organizationId,
                    );
                } catch (releaseError) {
                    console.error("[MAILHUB_USAGE] Failed to release a direct-send reservation.", {
                        errorName: releaseError instanceof Error ? releaseError.name : "UnknownError",
                    });
                    throw new AppError(
                        status.INTERNAL_SERVER_ERROR,
                        "Message sending failed, but its quota reservation could not be released. The reservation remains counted until the daily reset.",
                    );
                }
            }
            throw error;
        }
        await createWorkspaceNotification({
            userId: user.userId,
            organizationId,
            type: result.acceptedCount > 0 ? "EMAIL_SENT" : "EMAIL_SEND_FAILED",
            dedupeKey: `mailbox.email.${mailboxId}.${req.requestId ?? randomUUID()}`,
            resourceType: "sent",
            body: result.acceptedCount > 0 && result.rejectedCount > 0
                ? "Your message was accepted for some recipients; others were rejected."
                : undefined,
        });

        if (reservation && result.acceptedCount > 0) {
            try {
                await completeDirectMailboxSend(
                    reservation.reservationId,
                    user.userId,
                    organizationId,
                );
            } catch {
                throw new AppError(
                    status.INTERNAL_SERVER_ERROR,
                    "The message may have been sent, but its usage could not be finalized. Check Sent mail before retrying.",
                );
            }
        } else if (reservation) {
            await releaseDirectMailboxSendReservation(
                reservation.reservationId,
                user.userId,
                organizationId,
            );
        }

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: result.rejectedCount > 0
                ? "Email sent to accepted recipients; some recipients were rejected."
                : "Email sent successfully.",
            result,
        });
    }),

    listDrafts: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const result = await MailboxDraftService.list(organizationId, mailboxId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Saved drafts retrieved successfully.",
            result,
        });
    }),

    getDraft: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const draftId = getPathId(req.params.draftId, "Draft ID");
        const result = await MailboxDraftService.get(organizationId, mailboxId, draftId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Saved draft retrieved successfully.",
            result,
        });
    }),

    createDraft: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const input = saveMailboxDraftSchema.parse(req.body);
        const result = await MailboxDraftService.create(organizationId, mailboxId, input);
        sendResponse(res, {
            httpStatusCode: status.CREATED,
            success: true,
            message: "Draft saved successfully.",
            result,
        });
    }),

    updateDraft: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const draftId = getPathId(req.params.draftId, "Draft ID");
        const input = saveMailboxDraftSchema.parse(req.body);
        const result = await MailboxDraftService.update(organizationId, mailboxId, draftId, input);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Draft updated successfully.",
            result,
        });
    }),

    deleteDraft: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const mailboxId = getPathId(req.params.mailboxId, "Mailbox ID");
        const draftId = getPathId(req.params.draftId, "Draft ID");
        await MailboxDraftService.delete(organizationId, mailboxId, draftId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Draft deleted successfully.",
            result: null,
        });
    }),
};
