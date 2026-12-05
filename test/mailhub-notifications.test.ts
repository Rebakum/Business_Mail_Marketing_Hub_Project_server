import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AppError } from "../src/app/errorHelpers/AppError";
import { prisma } from "../src/app/lib/prisma";
import {
    countUnreadWorkspaceNotifications,
    createWorkspaceNotification,
    deleteWorkspaceNotification,
    listWorkspaceNotifications,
    markAllWorkspaceNotificationsRead,
    markWorkspaceNotificationRead,
} from "../src/app/module/mailHub/notification.service";

const userId = "00000000-0000-4000-8000-000000000001";
const organizationId = "00000000-0000-4000-8000-000000000002";
const notificationId = "00000000-0000-4000-8000-000000000003";

function ownerScope() {
    return {
        userId,
        OR: [
            { organizationId: null },
            {
                organization: {
                    is: {
                        isDeleted: false,
                        members: {
                            some: { userId, removedAt: null, role: "OWNER" },
                        },
                    },
                },
            },
        ],
    };
}

function replacePrismaMethod(
    t: TestContext,
    delegate: object,
    methodName: string,
    implementation: unknown,
) {
    const descriptor = Object.getOwnPropertyDescriptor(delegate, methodName);
    Object.defineProperty(delegate, methodName, {
        configurable: true,
        writable: true,
        value: implementation,
    });
    t.after(() => {
        if (descriptor) Object.defineProperty(delegate, methodName, descriptor);
        else Reflect.deleteProperty(delegate, methodName);
    });
}

test("notification list and unread count are scoped to the authenticated owner", async (t) => {
    let listWhere: unknown;
    let countWhere: unknown;
    replacePrismaMethod(t, prisma.notification, "findMany", async (args: Parameters<typeof prisma.notification.findMany>[0]) => {
        if (!args) throw new Error("Expected list query arguments.");
        listWhere = args.where;
        return [];
    });
    replacePrismaMethod(t, prisma.notification, "count", async (args: Parameters<typeof prisma.notification.count>[0]) => {
        if (!args) throw new Error("Expected unread-count query arguments.");
        countWhere = args.where;
        return 0;
    });

    await listWorkspaceNotifications(userId, 1, 20);
    await countUnreadWorkspaceNotifications(userId);

    assert.deepEqual(listWhere, ownerScope());
    assert.deepEqual(countWhere, { ...ownerScope(), isRead: false });
});

test("mark-read rejects a notification not visible to this owner", async (t) => {
    let updateWhere: unknown;
    replacePrismaMethod(t, prisma.notification, "updateMany", async (args: Parameters<typeof prisma.notification.updateMany>[0]) => {
        if (!args) throw new Error("Expected mark-read query arguments.");
        updateWhere = args.where;
        return { count: 0 };
    });

    await assert.rejects(
        markWorkspaceNotificationRead(userId, notificationId),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    assert.deepEqual(updateWhere, { id: notificationId, ...ownerScope() });
});

test("mark-all and delete operations retain user and workspace ownership filters", async (t) => {
    const observed: unknown[] = [];
    replacePrismaMethod(t, prisma.notification, "updateMany", async (args: Parameters<typeof prisma.notification.updateMany>[0]) => {
        if (!args) throw new Error("Expected mark-all query arguments.");
        observed.push(args.where);
        return { count: 1 };
    });
    replacePrismaMethod(t, prisma.notification, "deleteMany", async (args: Parameters<typeof prisma.notification.deleteMany>[0]) => {
        if (!args) throw new Error("Expected delete query arguments.");
        observed.push(args.where);
        return { count: 1 };
    });

    await markAllWorkspaceNotificationsRead(userId);
    await deleteWorkspaceNotification(userId, notificationId);

    assert.deepEqual(observed[0], { ...ownerScope(), isRead: false });
    assert.deepEqual(observed[1], { id: notificationId, ...ownerScope() });
});

test("event notification writes use database idempotency for duplicate processing", async (t) => {
    let writeArgs: unknown;
    replacePrismaMethod(t, prisma.membership, "findFirst", async () => ({ id: "membership-id" }));
    replacePrismaMethod(t, prisma.notification, "createMany", async (args: Parameters<typeof prisma.notification.createMany>[0]) => {
        if (!args) throw new Error("Expected notification create arguments.");
        writeArgs = args;
        return { count: 0 };
    });

    const created = await createWorkspaceNotification({
        userId,
        organizationId,
        type: "CAMPAIGN_CREATED",
        dedupeKey: "campaign.created.00000000-0000-4000-8000-000000000004",
        resourceType: "campaign",
        resourceId: notificationId,
    });

    assert.equal(created, true);
    assert.deepEqual(writeArgs, {
        data: [{
            userId,
            organizationId,
            type: "CAMPAIGN_CREATED",
            title: "Campaign created",
            body: "A campaign draft was created in your workspace.",
            resourceType: "campaign",
            resourceId: notificationId,
            dedupeKey: "campaign.created.00000000-0000-4000-8000-000000000004",
        }],
        skipDuplicates: true,
    });
});

test("OWNER actors receive personal-workspace notifications while MEMBER-only access does not", async (t) => {
    for (const membershipRole of ["OWNER", "MEMBER"] as const) {
        let membershipWhere: unknown;
        replacePrismaMethod(t, prisma.membership, "findFirst", async (args: Parameters<typeof prisma.membership.findFirst>[0]) => {
            if (!args?.where) throw new Error("Expected membership lookup arguments.");
            membershipWhere = args.where;
            return membershipRole === "OWNER" && args.where.role === "OWNER"
                ? { id: "owner-membership" }
                : null;
        });
        replacePrismaMethod(t, prisma.notification, "createMany", async () => ({ count: 1 }));

        const created = await createWorkspaceNotification({
            userId,
            organizationId,
            type: "CAMPAIGN_CREATED",
            dedupeKey: `campaign.created.owner-member.${membershipRole}`,
            resourceType: "campaign",
            resourceId: notificationId,
        });
        assert.equal(created, membershipRole === "OWNER");
        assert.deepEqual(membershipWhere, {
            userId,
            organizationId,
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
        });
    }
});

test("SUPER_ADMIN owners and only the targeted user receive workspace notifications", async (t) => {
    const superAdminId = "00000000-0000-4000-8000-000000000099";
    const queries: Array<Record<string, unknown>> = [];
    replacePrismaMethod(t, prisma.membership, "findFirst", async (args: Parameters<typeof prisma.membership.findFirst>[0]) => {
        const where = args?.where as Record<string, unknown> | undefined;
        if (!where) throw new Error("Expected membership lookup arguments.");
        queries.push(where);
        return where.userId === superAdminId ? { id: "super-admin-owner" } : null;
    });
    replacePrismaMethod(t, prisma.notification, "createMany", async () => ({ count: 1 }));

    assert.equal(await createWorkspaceNotification({
        userId: superAdminId,
        organizationId,
        type: "CAMPAIGN_COMPLETED",
        dedupeKey: "campaign.finished.super-admin",
        resourceType: "campaign",
        resourceId: notificationId,
    }), true);
    assert.deepEqual(queries[0].user, {
        isDeleted: false,
        status: "ACTIVE",
        OR: [
            { accountType: "CUSTOMER", platformRole: null },
            { accountType: "STAFF", platformRole: "SUPER_ADMIN" },
        ],
    });

    assert.equal(await createWorkspaceNotification({
        userId: "00000000-0000-4000-8000-000000000098",
        organizationId,
        type: "CAMPAIGN_COMPLETED",
        dedupeKey: "campaign.finished.other-user",
        resourceType: "campaign",
        resourceId: notificationId,
    }), false);
    assert.equal(queries[1].userId, "00000000-0000-4000-8000-000000000098");
});

test("campaign retry and summary notifications use stable campaign dedupe keys", async (t) => {
    replacePrismaMethod(t, prisma.membership, "findFirst", async () => ({ id: "membership-id" }));
    const writeKeys: string[] = [];
    replacePrismaMethod(t, prisma.notification, "createMany", async (args: Parameters<typeof prisma.notification.createMany>[0]) => {
        if (!args) throw new Error("Expected notification create arguments.");
        const data = Array.isArray(args.data) ? args.data : [args.data];
        const dedupeKey = data[0]?.dedupeKey;
        if (typeof dedupeKey === "string") writeKeys.push(dedupeKey);
        return { count: writeKeys.filter((key) => key === dedupeKey).length === 1 ? 1 : 0 };
    });

    await createWorkspaceNotification({
        userId,
        organizationId,
        type: "CAMPAIGN_QUEUED",
        dedupeKey: `campaign.retry-queued.${notificationId}`,
        resourceType: "campaign",
        resourceId: notificationId,
    });
    await createWorkspaceNotification({
        userId,
        organizationId,
        type: "CAMPAIGN_QUEUED",
        dedupeKey: `campaign.retry-queued.${notificationId}`,
        resourceType: "campaign",
        resourceId: notificationId,
    });
    await createWorkspaceNotification({
        userId,
        organizationId,
        type: "CAMPAIGN_COMPLETED",
        dedupeKey: `campaign.finished.${notificationId}`,
        resourceType: "campaign",
        resourceId: notificationId,
    });
    await createWorkspaceNotification({
        userId,
        organizationId,
        type: "CAMPAIGN_PARTIALLY_COMPLETED",
        dedupeKey: `campaign.finished.${notificationId}`,
        resourceType: "campaign",
        resourceId: notificationId,
    });

    assert.deepEqual(writeKeys, [
        `campaign.retry-queued.${notificationId}`,
        `campaign.retry-queued.${notificationId}`,
        `campaign.finished.${notificationId}`,
        `campaign.finished.${notificationId}`,
    ]);
});
