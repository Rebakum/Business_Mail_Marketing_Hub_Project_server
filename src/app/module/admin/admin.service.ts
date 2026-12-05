import { prisma } from "@/app/lib/prisma";
import { auth } from "@/app/lib/auth";
import { AppError } from "@/app/errorHelpers/AppError";
import { generateTempPassword } from "@/app/utils/generateTempPassword";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { AccountType, PlatformRole, UserStatus } from "../../../../prisma/generated/prisma/enums";
import {
    getUserManagementBlockReason,
    ICreatePlanPayload,
    IListUsersQuery,
    ICreateStaffPayload,
    IUpdateStaffProfilePayload,
    IUpdatePlanPayload,
    IWorkspaceSubscriptionPayload,
} from "./admin.validation";
import status from "http-status";

// ─── Internal helper: rollback orphaned auth user on post-signup failure ─────
async function rollbackOrphanedUser(userId: string) {
    try {
        await prisma.user.delete({ where: { id: userId } });
    } catch (cleanupError) {
        const errorName = cleanupError instanceof Error ? cleanupError.name : "UnknownError";
        console.error(`[ADMIN_SERVICE][ROLLBACK_FAILED] Cleanup failed (${errorName}); manual database intervention may be required.`);
    }
}

// ─── Internal helper: get requester's full DB record and verify they exist ────
async function getVerifiedRequester(requesterId: string) {
    const requester = await prisma.user.findUnique({
        where: { id: requesterId },
        select: { id: true, platformRole: true, accountType: true, isDeleted: true, status: true },
    });

    if (
        !requester ||
        requester.isDeleted ||
        requester.status !== UserStatus.ACTIVE ||
        requester.accountType !== AccountType.STAFF ||
        !requester.platformRole
    ) {
        throw new AppError(status.UNAUTHORIZED, "Requester account not found.");
    }

    return requester;
}

async function requireSuperAdmin(requesterId: string, message: string) {
    const requester = await getVerifiedRequester(requesterId);
    if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
        throw new AppError(status.FORBIDDEN, message);
    }
}

const publicPlanSelect = {
    id: true,
    name: true,
    code: true,
    priceCents: true,
    currency: true,
    interval: true,
    seatLimit: true,
    campaignLimit: true,
    contactLimit: true,
    isActive: true,
    createdAt: true,
} as const;

function getUtcDayStart(date: Date) {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function getUserAnalyticsCtes(since: Date, until: Date) {
    return Prisma.sql`
        WITH campaign_stats AS (
            SELECT c."createdById" AS "userId", COUNT(c."id")::int AS "campaignCount"
            FROM "campaign" c
            JOIN "organization" o ON o."id" = c."organizationId"
            WHERE o."isDeleted" = false
            GROUP BY c."createdById"
        ),
        sent_stats AS (
            SELECT c."createdById" AS "userId", COUNT(r."id")::int AS "sent30"
            FROM "campaign_recipient" r
            JOIN "campaign" c ON c."id" = r."campaignId"
            JOIN "organization" o ON o."id" = c."organizationId"
            WHERE o."isDeleted" = false
                AND r."sentAt" >= ${since}
                AND r."sentAt" < ${until}
            GROUP BY c."createdById"
        ),
        contact_stats AS (
            SELECT m."userId", COUNT(c."id")::int AS "contactCount"
            FROM "membership" m
            JOIN "organization" o ON o."id" = m."organizationId"
            JOIN "contact" c ON c."organizationId" = o."id"
            WHERE m."role" = 'OWNER'
                AND m."removedAt" IS NULL
                AND o."isDeleted" = false
                AND c."status" = 'ACTIVE'
            GROUP BY m."userId"
        ),
        subscription_stats AS (
            SELECT m."userId",
                STRING_AGG(
                    DISTINCT p."name" || ' (' || s."status"::text || ')',
                    ', '
                    ORDER BY (p."name" || ' (' || s."status"::text || ')')
                ) AS "planStatus"
            FROM "membership" m
            JOIN "organization" o ON o."id" = m."organizationId"
            JOIN "subscription" s ON s."organizationId" = o."id"
            JOIN "plan" p ON p."id" = s."planId"
            WHERE m."role" = 'OWNER'
                AND m."removedAt" IS NULL
                AND o."isDeleted" = false
            GROUP BY m."userId"
        )
    `;
}

export const AdminService = {

    // ─────────────────────────────────────────────────────────────────────────
    // CREATE EXECUTIVE ADMIN
    // Who can call: SUPER_ADMIN only
    // ─────────────────────────────────────────────────────────────────────────
    async createExecutiveAdmin(requesterId: string, payload: ICreateStaffPayload) {
        const requester = await getVerifiedRequester(requesterId);

        // Permission guard (belt-and-suspenders — middleware already checked, but service must be safe standalone)
        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins can create Executive Admins.");
        }

        const normalizedEmail = payload.email.toLowerCase().trim();

        // Pre-check: email must not already exist
        const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (existing) {
            throw new AppError(status.CONFLICT, "An account with this email already exists.");
        }

        // Generate a temp password — admin will share this with the new exec admin
        const tempPassword = generateTempPassword();
        // Step 1: Create via Better-Auth (handles password hashing consistently with login)
        let authData;
        try {
            authData = await auth.api.signUpEmail({
                body: { name: payload.name, email: normalizedEmail, password: tempPassword },
                headers: new Headers(),
            });
        } catch (error: any) {
            const errorName = error instanceof Error ? error.name : "UnknownError";
            console.error(`[ADMIN_SERVICE] Better Auth staff account creation failed (${errorName}).`);
            throw new AppError(
                error?.status ?? status.BAD_REQUEST,
                "Failed to create account."
            );
        }

        if (!authData?.user) {
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Account creation returned no user data.");
        }

        const newUserId = authData.user.id;

        // Step 2: Promote to EXECUTIVE_ADMIN + STAFF
        try {
            const promoted = await prisma.user.update({
                where: { id: newUserId },
                data: {
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.EXECUTIVE_ADMIN,
                    emailVerified: true, // admin-created accounts are pre-verified
                },
                select: {
                    id: true, name: true, email: true,
                    accountType: true, platformRole: true, status: true, createdAt: true,
                },
            });

            return { user: promoted };
        } catch (error) {
            const errorName = error instanceof Error ? error.name : "UnknownError";
            console.error(`[ADMIN_SERVICE] Executive Admin role assignment failed (${errorName}); rolling back account.`);
            await rollbackOrphanedUser(newUserId);
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Account creation could not be completed. Please try again.");
        }
    },

    // ─────────────────────────────────────────────────────────────────────────
    // CREATE EMPLOYEE
    // Who can call: SUPER_ADMIN only
    // ─────────────────────────────────────────────────────────────────────────
    async createEmployee(requesterId: string, payload: ICreateStaffPayload) {
        const requester = await getVerifiedRequester(requesterId);

        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins can create Employees.");
        }

        const normalizedEmail = payload.email.toLowerCase().trim();

        // Pre-check: email uniqueness
        const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (existing) {
            throw new AppError(status.CONFLICT, "An account with this email already exists.");
        }

        const tempPassword = generateTempPassword();
        // Step 1: Create via Better-Auth
        let authData;
        try {
            authData = await auth.api.signUpEmail({
                body: { name: payload.name, email: normalizedEmail, password: tempPassword },
                headers: new Headers(),
            });
        } catch (error: any) {
            const errorName = error instanceof Error ? error.name : "UnknownError";
            console.error(`[ADMIN_SERVICE] Better Auth staff account creation failed (${errorName}).`);
            throw new AppError(
                error?.status ?? status.BAD_REQUEST,
                "Failed to create account."
            );
        }

        if (!authData?.user) {
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Account creation returned no user data.");
        }

        const newUserId = authData.user.id;

        // Step 2: Promote to EMPLOYEE + STAFF
        try {
            const promoted = await prisma.user.update({
                where: { id: newUserId },
                data: {
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.EMPLOYEE,
                    emailVerified: true,
                },
                select: {
                    id: true, name: true, email: true,
                    accountType: true, platformRole: true, status: true, createdAt: true,
                },
            });

            return { user: promoted };
        } catch (error) {
            const errorName = error instanceof Error ? error.name : "UnknownError";
            console.error(`[ADMIN_SERVICE] Employee role assignment failed (${errorName}); rolling back account.`);
            await rollbackOrphanedUser(newUserId);
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Account creation could not be completed. Please try again.");
        }
    },

    // ─────────────────────────────────────────────────────────────────────────
    // GET ALL USERS (paginated)
    // Who can call: SUPER_ADMIN only
    // ─────────────────────────────────────────────────────────────────────────
    async getAllUsers(requesterId: string, page = 1, limit = 20, filters: IListUsersQuery = {
        page,
        limit,
        sortBy: "sent30",
        sortOrder: "desc",
    }) {
        const requester = await getVerifiedRequester(requesterId);
        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins can view all users.");
        }

        const skip = (page - 1) * limit;
        const now = new Date();
        const dailyStart = getUtcDayStart(now);
        dailyStart.setUTCDate(dailyStart.getUTCDate() - 29);
        const dailyEnd = now;
        const analyticsCtes = getUserAnalyticsCtes(dailyStart, dailyEnd);
        const whereParts: Prisma.Sql[] = [Prisma.sql`u."isDeleted" = false`];
        if (filters.status) whereParts.push(Prisma.sql`u."status" = ${filters.status}::"UserStatus"`);
        if (filters.accountType) {
            whereParts.push(Prisma.sql`u."accountType" = ${filters.accountType}::"AccountType"`);
        }
        if (filters.role === "CUSTOMER") {
            whereParts.push(Prisma.sql`u."accountType" = ${AccountType.CUSTOMER}::"AccountType"`);
        } else if (filters.role) {
            whereParts.push(Prisma.sql`u."platformRole" = ${filters.role}::"PlatformRole"`);
        }
        if (filters.search) {
            const searchTerm = `%${filters.search}%`;
            whereParts.push(Prisma.sql`(u."name" ILIKE ${searchTerm} OR u."email" ILIKE ${searchTerm})`);
        }
        const whereSql = Prisma.join(whereParts, " AND ");
        const sortColumns: Record<IListUsersQuery["sortBy"], Prisma.Sql> = {
            sent30: Prisma.sql`COALESCE(ss."sent30", 0)`,
            campaignCount: Prisma.sql`COALESCE(cs."campaignCount", 0)`,
            contactCount: Prisma.sql`COALESCE(cts."contactCount", 0)`,
            createdAt: Prisma.sql`u."createdAt"`,
            lastLogin: Prisma.sql`u."lastLogin"`,
            name: Prisma.sql`u."name"`,
        };
        const direction = Prisma.raw(filters.sortOrder === "asc" ? "ASC" : "DESC");
        const [userRows, totalRows, totalUsers, loginsToday, loginsSevenDays, activeSubscriptions, sentThisMonth, totalCampaigns, roleGroups, topSenders] = await Promise.all([
            prisma.$queryRaw<Array<{
                id: string;
                name: string;
                email: string;
                accountType: AccountType;
                platformRole: PlatformRole | null;
                status: UserStatus;
                createdAt: Date;
                lastLogin: Date | null;
                campaignCount: number;
                sent30: number;
                contactCount: number;
                planStatus: string | null;
            }>>(Prisma.sql`
                ${analyticsCtes}
                SELECT u."id", u."name", u."email", u."accountType", u."platformRole",
                    u."status", u."createdAt", u."lastLogin",
                    COALESCE(cs."campaignCount", 0)::int AS "campaignCount",
                    COALESCE(ss."sent30", 0)::int AS "sent30",
                    COALESCE(cts."contactCount", 0)::int AS "contactCount",
                    subs."planStatus"
                FROM "user" u
                LEFT JOIN campaign_stats cs ON cs."userId" = u."id"
                LEFT JOIN sent_stats ss ON ss."userId" = u."id"
                LEFT JOIN contact_stats cts ON cts."userId" = u."id"
                LEFT JOIN subscription_stats subs ON subs."userId" = u."id"
                WHERE ${whereSql}
                ORDER BY ${sortColumns[filters.sortBy]} ${direction} NULLS LAST, u."id" ASC
                LIMIT ${limit} OFFSET ${skip}
            `),
            prisma.$queryRaw<Array<{ total: number }>>(Prisma.sql`
                SELECT COUNT(*)::int AS "total"
                FROM "user" u
                WHERE ${whereSql}
            `),
            prisma.user.count({ where: { isDeleted: false } }),
            prisma.session.count({ where: { createdAt: { gte: dailyStart, lt: now } } }),
            prisma.session.count({ where: { createdAt: { gte: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), lt: now } } }),
            prisma.subscription.count({
                where: { status: "ACTIVE", organization: { isDeleted: false } },
            }),
            prisma.campaignRecipient.count({
                where: {
                    sentAt: {
                        gte: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
                        lt: now,
                    },
                    campaign: { organization: { isDeleted: false } },
                },
            }),
            prisma.campaign.count({ where: { organization: { isDeleted: false } } }),
            prisma.user.groupBy({
                by: ["accountType", "platformRole"],
                where: { isDeleted: false },
                _count: { _all: true },
            }),
            prisma.$queryRaw<Array<{ id: string; name: string; sent: number }>>(Prisma.sql`
                ${analyticsCtes}
                SELECT u."id", u."name", COALESCE(ss."sent30", 0)::int AS "sent"
                FROM "user" u
                LEFT JOIN sent_stats ss ON ss."userId" = u."id"
                WHERE u."isDeleted" = false
                ORDER BY "sent" DESC, u."name" ASC, u."id" ASC
                LIMIT 5
            `),
        ]);
        const userIds = userRows.map((user) => user.id);
        const dailyRows = userIds.length
            ? await prisma.$queryRaw<Array<{ userId: string; date: string; sent: number }>>(Prisma.sql`
                SELECT c."createdById" AS "userId",
                    TO_CHAR((r."sentAt" AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS "date",
                    COUNT(r."id")::int AS "sent"
                FROM "campaign_recipient" r
                JOIN "campaign" c ON c."id" = r."campaignId"
                JOIN "organization" o ON o."id" = c."organizationId"
                WHERE c."createdById" IN (${Prisma.join(userIds)})
                    AND o."isDeleted" = false
                    AND r."sentAt" >= ${dailyStart}
                    AND r."sentAt" < ${dailyEnd}
                GROUP BY c."createdById", (r."sentAt" AT TIME ZONE 'UTC')::date
            `)
            : [];
        const dailyByUser = new Map<string, Map<string, number>>();
        for (const row of dailyRows) {
            const userDaily = dailyByUser.get(row.userId) ?? new Map<string, number>();
            userDaily.set(row.date, row.sent);
            dailyByUser.set(row.userId, userDaily);
        }
        const users = userRows.map((user) => ({
            ...user,
            dailySent: Array.from({ length: 30 }, (_, index) => {
                const date = new Date(dailyStart);
                date.setUTCDate(date.getUTCDate() + index);
                const key = date.toISOString().slice(0, 10);
                return { date: key, sent: dailyByUser.get(user.id)?.get(key) ?? 0 };
            }),
        }));

        return {
            users,
            meta: { page, limit, total: totalRows[0]?.total ?? 0, totalPages: Math.ceil((totalRows[0]?.total ?? 0) / limit) },
            summary: {
                totalUsers,
                loginsToday,
                loginsSevenDays,
                activeSubscriptions,
                sentThisMonth,
                totalCampaigns,
            },
            roleBreakdown: roleGroups.map((group) => ({
                role: group.platformRole ?? group.accountType,
                count: group._count._all,
            })),
            topSenders,
        };
    },

    // ─────────────────────────────────────────────────────────────────────────
    // GET ALL EMPLOYEES (paginated)
    // Who can call: SUPER_ADMIN only
    // Neither can see Super Admins or other Executive Admins via this endpoint
    // ─────────────────────────────────────────────────────────────────────────
    async getAllEmployees(requesterId: string, page = 1, limit = 20) {
        const requester = await getVerifiedRequester(requesterId);

        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins can view Employees.");
        }

        const skip = (page - 1) * limit;

        const [employees, total] = await Promise.all([
            prisma.user.findMany({
                where: {
                    isDeleted: false,
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.EMPLOYEE,
                },
                select: {
                    id: true, name: true, email: true,
                    accountType: true, platformRole: true,
                    status: true, emailVerified: true,
                    lastLogin: true, createdAt: true,
                },
                orderBy: { createdAt: "desc" },
                skip,
                take: limit,
            }),
            prisma.user.count({
                where: {
                    isDeleted: false,
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.EMPLOYEE,
                },
            }),
        ]);

        return {
            employees,
            meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
    },

    // ─────────────────────────────────────────────────────────────────────────
    // GET OWN PROFILE
    // Who can call: any STAFF user
    // ─────────────────────────────────────────────────────────────────────────
    async getMyProfile(userId: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true, name: true, email: true,
                accountType: true, platformRole: true,
                status: true, emailVerified: true,
                timezone: true, country: true,
                lastLogin: true, createdAt: true, updatedAt: true,
            },
        });

        if (!user) {
            throw new AppError(status.NOT_FOUND, "User not found.");
        }

        return user;
    },

    // ─────────────────────────────────────────────────────────────────────────
    // UPDATE OWN PROFILE
    // Who can call: any STAFF user (cannot change role or email)
    // ─────────────────────────────────────────────────────────────────────────
    async updateMyProfile(userId: string, payload: IUpdateStaffProfilePayload) {
        const existing = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, isDeleted: true } });
        if (!existing || existing.isDeleted) {
            throw new AppError(status.NOT_FOUND, "User not found.");
        }

        // Build update data from only the provided fields
        const updateData: Record<string, string> = {};
        if (payload.name !== undefined) updateData.name = payload.name;
        if (payload.timezone !== undefined) updateData.timezone = payload.timezone;
        if (payload.country !== undefined) updateData.country = payload.country;

        const updated = await prisma.user.update({
            where: { id: userId },
            data: updateData,
            select: {
                id: true, name: true, email: true,
                accountType: true, platformRole: true,
                timezone: true, country: true,
                updatedAt: true,
            },
        });

        return updated;
    },

    async getBillingOverview(requesterId: string) {
        await requireSuperAdmin(requesterId, "Only Super Admins can view billing.");
        const [plans, workspaces] = await Promise.all([
            prisma.plan.findMany({
                select: publicPlanSelect,
                orderBy: [{ isActive: "desc" }, { priceCents: "asc" }],
            }),
            prisma.organization.findMany({
                where: { isDeleted: false },
                select: {
                    id: true,
                    name: true,
                    subscription: {
                        select: {
                            id: true,
                            status: true,
                            trialEndsAt: true,
                            currentPeriodEnd: true,
                            plan: {
                                select: {
                                    id: true,
                                    name: true,
                                    code: true,
                                    priceCents: true,
                                    currency: true,
                                    interval: true,
                                    isActive: true,
                                },
                            },
                        },
                    },
                },
                orderBy: { name: "asc" },
            }),
        ]);
        const statusCounts = {
            ACTIVE: 0,
            TRIALING: 0,
            PAST_DUE: 0,
            CANCELLED: 0,
            EXPIRED: 0,
            NONE: 0,
        };
        let monthlyRevenueCents = 0;
        const subscriptions = workspaces.map((workspace) => {
            const subscription = workspace.subscription;
            if (!subscription) {
                statusCounts.NONE += 1;
            } else {
                statusCounts[subscription.status] += 1;
                if (subscription.status === "ACTIVE") {
                    monthlyRevenueCents += subscription.plan.interval === "YEARLY"
                        ? subscription.plan.priceCents / 12
                        : subscription.plan.priceCents;
                }
            }
            return {
                workspaceId: workspace.id,
                workspaceName: workspace.name,
                subscription,
            };
        });
        return {
            summary: {
                totalWorkspaces: workspaces.length,
                active: statusCounts.ACTIVE,
                trialing: statusCounts.TRIALING,
                cancelled: statusCounts.CANCELLED,
                monthlyRevenueBdt: Math.round(monthlyRevenueCents) / 100,
                statusCounts,
            },
            plans,
            subscriptions,
        };
    },

    async createPlan(requesterId: string, payload: ICreatePlanPayload) {
        await requireSuperAdmin(requesterId, "Only Super Admins can create plans.");
        if (await prisma.plan.findUnique({ where: { code: payload.code }, select: { id: true } })) {
            throw new AppError(status.CONFLICT, "A plan with this code already exists.");
        }
        return prisma.plan.create({
            data: payload,
            select: publicPlanSelect,
        });
    },

    async updatePlan(requesterId: string, planId: string, payload: IUpdatePlanPayload) {
        await requireSuperAdmin(requesterId, "Only Super Admins can update plans.");
        const existing = await prisma.plan.findUnique({ where: { id: planId }, select: { id: true } });
        if (!existing) throw new AppError(status.NOT_FOUND, "Plan not found.");
        if (
            payload.code &&
            await prisma.plan.findFirst({
                where: { code: payload.code, id: { not: planId } },
                select: { id: true },
            })
        ) {
            throw new AppError(status.CONFLICT, "A plan with this code already exists.");
        }
        return prisma.plan.update({
            where: { id: planId },
            data: payload,
            select: publicPlanSelect,
        });
    },

    async deactivatePlan(requesterId: string, planId: string) {
        await requireSuperAdmin(requesterId, "Only Super Admins can deactivate plans.");
        const existing = await prisma.plan.findUnique({ where: { id: planId }, select: { id: true } });
        if (!existing) throw new AppError(status.NOT_FOUND, "Plan not found.");
        return prisma.plan.update({
            where: { id: planId },
            data: { isActive: false },
            select: publicPlanSelect,
        });
    },

    async setWorkspaceSubscription(
        requesterId: string,
        organizationId: string,
        payload: IWorkspaceSubscriptionPayload,
    ) {
        await requireSuperAdmin(requesterId, "Only Super Admins can manage subscriptions.");
        const [organization, plan] = await Promise.all([
            prisma.organization.findFirst({
                where: { id: organizationId, isDeleted: false },
                select: { id: true },
            }),
            prisma.plan.findUnique({
                where: { id: payload.planId },
                select: { id: true, isActive: true },
            }),
        ]);
        if (!organization) throw new AppError(status.NOT_FOUND, "Workspace not found.");
        if (!plan || !plan.isActive) throw new AppError(status.BAD_REQUEST, "Choose an active plan.");
        const data = {
            planId: payload.planId,
            status: payload.status,
            trialEndsAt: payload.trialEndsAt ? new Date(payload.trialEndsAt) : null,
            currentPeriodEnd: payload.currentPeriodEnd ? new Date(payload.currentPeriodEnd) : null,
            cancelledAt: payload.status === "CANCELLED" ? new Date() : null,
        };
        return prisma.subscription.upsert({
            where: { organizationId },
            create: { organizationId, ...data },
            update: data,
            select: {
                id: true,
                organizationId: true,
                status: true,
                trialEndsAt: true,
                currentPeriodEnd: true,
                plan: { select: { id: true, name: true, code: true, priceCents: true, currency: true, interval: true } },
                organization: { select: { id: true, name: true } },
            },
        });
    },

    // ─────────────────────────────────────────────────────────────────────────
    // SOFT DELETE USER
    // Who can call: SUPER_ADMIN only
    // Cannot delete: themselves
    // ─────────────────────────────────────────────────────────────────────────
    async deleteUser(requesterId: string, targetUserId: string) {
        const requester = await getVerifiedRequester(requesterId);
        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins can delete users.");
        }

        if (requesterId === targetUserId) {
            throw new AppError(status.BAD_REQUEST, "You cannot delete your own account.");
        }

        return prisma.$transaction(async (transaction) => {
            const target = await transaction.user.findUnique({
                where: { id: targetUserId },
                select: { id: true, platformRole: true, status: true, isDeleted: true },
            });
            if (!target || target.isDeleted) {
                throw new AppError(status.NOT_FOUND, "User not found.");
            }
            const totalSuperAdminCount = target.platformRole === PlatformRole.SUPER_ADMIN
                ? await transaction.user.count({
                    where: {
                        accountType: AccountType.STAFF,
                        platformRole: PlatformRole.SUPER_ADMIN,
                        isDeleted: false,
                    },
                })
                : 0;
            const blockReason = getUserManagementBlockReason({
                requesterId,
                targetUserId,
                targetPlatformRole: target.platformRole,
                targetStatus: target.status,
                operation: "delete",
                activeSuperAdminCount: 0,
                totalSuperAdminCount,
            });
            if (blockReason === "last-super-admin") {
                throw new AppError(status.FORBIDDEN, "The last Super Admin cannot be deleted.");
            }
            await transaction.user.update({
                where: { id: targetUserId },
                data: { isDeleted: true, status: UserStatus.DEACTIVATED },
            });
            return { message: "User has been successfully deleted." };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    },

    // ─────────────────────────────────────────────────────────────────────────
    // SUSPEND USER
    // Who can call: SUPER_ADMIN only
    // ─────────────────────────────────────────────────────────────────────────
    async suspendUser(requesterId: string, targetUserId: string) {
        const requester = await getVerifiedRequester(requesterId);

        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "You do not have permission to suspend users.");
        }

        if (requesterId === targetUserId) {
            throw new AppError(status.BAD_REQUEST, "You cannot suspend your own account.");
        }

        return prisma.$transaction(async (transaction) => {
            const target = await transaction.user.findUnique({
                where: { id: targetUserId },
                select: { id: true, platformRole: true, status: true, isDeleted: true },
            });
            if (!target || target.isDeleted) {
                throw new AppError(status.NOT_FOUND, "User not found.");
            }
            if (target.status === UserStatus.SUSPENDED) {
                throw new AppError(status.CONFLICT, "This user is already suspended.");
            }
            const activeSuperAdminCount = target.platformRole === PlatformRole.SUPER_ADMIN
                ? await transaction.user.count({
                    where: {
                        accountType: AccountType.STAFF,
                        platformRole: PlatformRole.SUPER_ADMIN,
                        isDeleted: false,
                        status: UserStatus.ACTIVE,
                    },
                })
                : 0;
            const blockReason = getUserManagementBlockReason({
                requesterId,
                targetUserId,
                targetPlatformRole: target.platformRole,
                targetStatus: target.status,
                operation: "suspend",
                activeSuperAdminCount,
                totalSuperAdminCount: 0,
            });
            if (blockReason === "last-super-admin") {
                throw new AppError(status.FORBIDDEN, "The last Super Admin cannot be suspended.");
            }
            await transaction.user.update({
                where: { id: targetUserId },
                data: { status: UserStatus.SUSPENDED },
            });
            return { message: "User has been suspended." };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    },

    // ─────────────────────────────────────────────────────────────────────────
    // REINSTATE (UN-SUSPEND) USER
    // Who can call: SUPER_ADMIN only
    // ─────────────────────────────────────────────────────────────────────────
    async reinstateUser(requesterId: string, targetUserId: string) {
        const requester = await getVerifiedRequester(requesterId);

        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "You do not have permission to reinstate users.");
        }

        const target = await prisma.user.findUnique({
            where: { id: targetUserId },
            select: { id: true, platformRole: true, status: true, isDeleted: true },
        });

        if (!target || target.isDeleted) {
            throw new AppError(status.NOT_FOUND, "User not found.");
        }

        if (target.status !== UserStatus.SUSPENDED) {
            throw new AppError(status.CONFLICT, "This user is not currently suspended.");
        }

        await prisma.user.update({
            where: { id: targetUserId },
            data: { status: UserStatus.ACTIVE },
        });

        return { message: "User has been reinstated." };
    },
};
