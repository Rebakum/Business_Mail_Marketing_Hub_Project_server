import { Request, Response } from "express";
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
    updateMailboxSchema,
} from "./mailbox.validation";
import { MailboxImapService } from "./mailbox.imap.service";

function getPathId(value: string | string[] | undefined, fieldName: string): string {
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        throw new AppError(status.BAD_REQUEST, `${fieldName} is invalid.`);
    }
    return value;
}

export const MailboxController = {
    create: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = createMailboxSchema.parse(req.body);
        const result = await MailboxService.create(organizationId, req.user!.userId, input);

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
        const result = await MailboxImapService.testConnection(organizationId, mailboxId);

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
        const result = await MailboxImapService.getMessage(organizationId, mailboxId, folder, uid);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Mailbox message retrieved successfully.",
            result,
        });
    }),
};
