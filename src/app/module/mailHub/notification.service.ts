import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";

export const notificationTypes = [
    "CAMPAIGN_CREATED",
    "CAMPAIGN_QUEUED",
    "CAMPAIGN_STARTED",
    "CAMPAIGN_COMPLETED",
    "CAMPAIGN_PARTIALLY_COMPLETED",
    "CAMPAIGN_FAILED",
    "MAILBOX_CONNECTED",
    "IMAP_VERIFIED",
    "IMAP_VERIFICATION_FAILED",
    "SMTP_VERIFIED",
    "SMTP_VERIFICATION_FAILED",
    "MAILBOX_CONNECTION_ERROR",
    "CONTACT_IMPORT_SUCCEEDED",
    "CONTACT_IMPORT_PARTIAL",
    "CONTACT_IMPORT_FAILED",
    "EMAIL_SENT",
    "EMAIL_SEND_FAILED",
] as const;

export type NotificationType = typeof notificationTypes[number];
export type NotificationResourceType = "campaign" | "mailbox" | "contacts" | "sent";

const notificationContent: Record<NotificationType, { title: string; defaultBody: string }> = {
    CAMPAIGN_CREATED: { title: "Campaign created", defaultBody: "A campaign draft was created in your workspace." },
    CAMPAIGN_QUEUED: { title: "Campaign queued", defaultBody: "A campaign was queued in your workspace." },
    CAMPAIGN_STARTED: { title: "Campaign started", defaultBody: "A queued campaign has started sending." },
    CAMPAIGN_COMPLETED: { title: "Campaign completed", defaultBody: "Campaign sending has finished." },
    CAMPAIGN_PARTIALLY_COMPLETED: { title: "Campaign partially completed", defaultBody: "Campaign sending finished with some failed deliveries." },
    CAMPAIGN_FAILED: { title: "Campaign failed", defaultBody: "All campaign deliveries failed." },
    MAILBOX_CONNECTED: { title: "Mailbox connected", defaultBody: "A mailbox connection was verified." },
    IMAP_VERIFIED: { title: "IMAP verified", defaultBody: "IMAP verification succeeded." },
    IMAP_VERIFICATION_FAILED: { title: "IMAP verification failed", defaultBody: "IMAP verification did not succeed." },
    SMTP_VERIFIED: { title: "SMTP verified", defaultBody: "SMTP verification succeeded." },
    SMTP_VERIFICATION_FAILED: { title: "SMTP verification failed", defaultBody: "SMTP verification did not succeed." },
    MAILBOX_CONNECTION_ERROR: { title: "Mailbox connection error", defaultBody: "A mailbox connection needs attention." },
    CONTACT_IMPORT_SUCCEEDED: { title: "Contact import completed", defaultBody: "The contact CSV import completed." },
    CONTACT_IMPORT_PARTIAL: { title: "Contact import partially completed", defaultBody: "Some CSV rows were skipped or invalid." },
    CONTACT_IMPORT_FAILED: { title: "Contact import failed", defaultBody: "The contact CSV could not be imported." },
    EMAIL_SENT: { title: "Email sent", defaultBody: "Your email was accepted by the sending server." },
    EMAIL_SEND_FAILED: { title: "Email sending failed", defaultBody: "Your email could not be sent." },
};

interface NotificationWrite {
    userId: string;
    organizationId: string;
    type: NotificationType;
    dedupeKey: string;
    resourceType?: NotificationResourceType;
    resourceId?: string;
    body?: string;
}

function userWorkspaceScope(userId: string) {
    return {
        OR: [
            { organizationId: null },
            {
                organization: {
                    is: {
                        isDeleted: false,
                        members: {
                            some: { userId, removedAt: null, role: "OWNER" as const },
                        },
                    },
                },
            },
        ],
    };
}

function workspaceNotificationWhere(userId: string) {
    return { userId, ...userWorkspaceScope(userId) };
}

function safeErrorType(error: unknown): string {
    if (!(error instanceof Error)) return "UnknownError";
    const type = error.constructor.name;
    return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(type) ? type : "Error";
}

export async function createWorkspaceNotification(input: NotificationWrite): Promise<boolean> {
    try {
        const membership = await prisma.membership.findFirst({
            where: {
                userId: input.userId,
                organizationId: input.organizationId,
                removedAt: null,
                role: "OWNER",
                organization: { isDeleted: false },
                user: {
                    isDeleted: false,
                    status: "ACTIVE",
                    OR: [
                        { accountType: "CUSTOMER", platformRole: null },
                        { accountType: "STAFF", platformRole: "SUPER_ADMIN" },
                    ],
                },
            },
            select: { id: true },
        });
        if (!membership) return false;

        const content = notificationContent[input.type];
        await prisma.notification.createMany({
            data: [{
                userId: input.userId,
                organizationId: input.organizationId,
                type: input.type,
                title: content.title,
                body: input.body ?? content.defaultBody,
                resourceType: input.resourceType,
                resourceId: input.resourceId,
                dedupeKey: input.dedupeKey,
            }],
            skipDuplicates: true,
        });
        return true;
    } catch (error) {
        console.error("Mail Hub notification could not be persisted.", {
            type: input.type,
            errorType: safeErrorType(error),
        });
        return false;
    }
}

export async function listWorkspaceNotifications(
    userId: string,
    page: number,
    limit: number,
) {
    const where = workspaceNotificationWhere(userId);
    const [items, total] = await Promise.all([
        prisma.notification.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: (page - 1) * limit,
            take: limit,
            select: {
                id: true,
                organizationId: true,
                type: true,
                title: true,
                body: true,
                resourceType: true,
                resourceId: true,
                isRead: true,
                createdAt: true,
            },
        }),
        prisma.notification.count({ where }),
    ]);
    return { items, page, limit, total, totalPages: Math.ceil(total / limit) };
}

export async function countUnreadWorkspaceNotifications(userId: string): Promise<number> {
    return prisma.notification.count({
        where: { ...workspaceNotificationWhere(userId), isRead: false },
    });
}

export async function markWorkspaceNotificationRead(userId: string, notificationId: string) {
    const where = { id: notificationId, ...workspaceNotificationWhere(userId) };
    const updated = await prisma.notification.updateMany({ where, data: { isRead: true } });
    if (updated.count !== 1) throw new AppError(status.NOT_FOUND, "Notification not found.");
    return prisma.notification.findFirstOrThrow({
        where,
        select: {
            id: true,
            organizationId: true,
            type: true,
            title: true,
            body: true,
            resourceType: true,
            resourceId: true,
            isRead: true,
            createdAt: true,
        },
    });
}

export async function markAllWorkspaceNotificationsRead(userId: string): Promise<number> {
    const result = await prisma.notification.updateMany({
        where: { ...workspaceNotificationWhere(userId), isRead: false },
        data: { isRead: true },
    });
    return result.count;
}

export async function deleteWorkspaceNotification(userId: string, notificationId: string): Promise<void> {
    const result = await prisma.notification.deleteMany({
        where: { id: notificationId, ...workspaceNotificationWhere(userId) },
    });
    if (result.count !== 1) throw new AppError(status.NOT_FOUND, "Notification not found.");
}

export async function clearWorkspaceNotifications(userId: string): Promise<number> {
    const result = await prisma.notification.deleteMany({
        where: workspaceNotificationWhere(userId),
    });
    return result.count;
}
