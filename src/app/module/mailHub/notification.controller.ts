import { Request, Response } from "express";
import status from "http-status";
import { z } from "zod";
import { AppError } from "@/app/errorHelpers/AppError";
import { catchAsync } from "@/app/shared/catchAsync";
import { sendResponse } from "@/app/utils/sendResponse";
import {
    clearWorkspaceNotifications,
    countUnreadWorkspaceNotifications,
    deleteWorkspaceNotification,
    listWorkspaceNotifications,
    markAllWorkspaceNotificationsRead,
    markWorkspaceNotificationRead,
} from "./notification.service";

const notificationListQuery = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict();

function getNotificationId(value: string | string[] | undefined): string {
    if (typeof value !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        throw new AppError(status.BAD_REQUEST, "Notification ID is invalid.");
    }
    return value;
}

export const NotificationController = {
    list: catchAsync(async (req: Request, res: Response) => {
        const query = notificationListQuery.parse(req.query);
        const result = await listWorkspaceNotifications(req.user!.userId, query.page, query.limit);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Notifications retrieved successfully.",
            result,
        });
    }),

    unreadCount: catchAsync(async (req: Request, res: Response) => {
        const unreadCount = await countUnreadWorkspaceNotifications(req.user!.userId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Unread notification count retrieved successfully.",
            result: { unreadCount },
        });
    }),

    markRead: catchAsync(async (req: Request, res: Response) => {
        const notificationId = getNotificationId(req.params.notificationId);
        const result = await markWorkspaceNotificationRead(req.user!.userId, notificationId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Notification marked as read.",
            result,
        });
    }),

    markAllRead: catchAsync(async (req: Request, res: Response) => {
        const updated = await markAllWorkspaceNotificationsRead(req.user!.userId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Notifications marked as read.",
            result: { updated },
        });
    }),

    remove: catchAsync(async (req: Request, res: Response) => {
        const notificationId = getNotificationId(req.params.notificationId);
        await deleteWorkspaceNotification(req.user!.userId, notificationId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Notification deleted.",
            result: null,
        });
    }),

    clear: catchAsync(async (req: Request, res: Response) => {
        const deleted = await clearWorkspaceNotifications(req.user!.userId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Notifications cleared.",
            result: { deleted },
        });
    }),
};
