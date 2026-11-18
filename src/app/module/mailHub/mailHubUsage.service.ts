import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { envVars } from "@/app/config/env";
import { prisma } from "@/app/lib/prisma";
import { RecipientStatus } from "../../../../prisma/generated/prisma/enums";

const DAY_MS = 24 * 60 * 60 * 1000;
const DIRECT_SEND_RESERVATION_ACTION = "mailbox.direct_send_reserved";
const DIRECT_SEND_COMPLETED_ACTION = "mailbox.direct_send_sent";
const DIRECT_SEND_ACTIONS = [DIRECT_SEND_RESERVATION_ACTION, DIRECT_SEND_COMPLETED_ACTION];
const CAMPAIGN_SUBMITTED_STATUSES = [
    RecipientStatus.SENT,
    RecipientStatus.OPENED,
    RecipientStatus.CLICKED,
    RecipientStatus.REPLIED,
];

export interface UsageQuota {
    limit: number;
    used: number;
    remaining: number;
    resetsAt: string;
}

export interface CustomerMailHubQuotas {
    campaignDaily: UsageQuota;
    campaignPerMinute: UsageQuota;
    directSendDaily: UsageQuota;
}

export function utcDayBounds(now: Date): { start: Date; end: Date } {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    return { start, end: new Date(start.getTime() + DAY_MS) };
}

function quota(limit: number, used: number, resetsAt: Date): UsageQuota {
    return {
        limit,
        used,
        remaining: Math.max(0, limit - used),
        resetsAt: resetsAt.toISOString(),
    };
}

export function assertDirectSendQuotaAvailable(used: number, limit: number, resetsAt: Date): void {
    if (used >= limit) {
        throw new AppError(
            status.TOO_MANY_REQUESTS,
            `Your daily direct-send limit is reached. It resets at ${resetsAt.toISOString()}.`,
        );
    }
}

export async function getCustomerMailHubQuotas(
    organizationId: string,
    userId: string,
    limits: { dailySendLimit: number; ratePerMinute: number },
    now = new Date(),
): Promise<CustomerMailHubQuotas> {
    const { start, end } = utcDayBounds(now);
    const recentWindowStart = new Date(now.getTime() - 60_000);
    const [campaignDailyUsed, directDailyUsed, recentSubmissions] = await Promise.all([
        prisma.campaignRecipient.count({
            where: {
                campaign: { organizationId },
                OR: [
                    {
                        status: { in: CAMPAIGN_SUBMITTED_STATUSES },
                        sentAt: { gte: start, lt: end },
                    },
                    {
                        status: "PROCESSING",
                        startedAt: { gte: start, lt: end },
                    },
                ],
            },
        }),
        prisma.auditLog.count({
            where: {
                actorUserId: userId,
                action: { in: DIRECT_SEND_ACTIONS },
                createdAt: { gte: start, lt: end },
            },
        }),
        prisma.$queryRaw<Array<{ count: number; oldest: Date | null }>>`
            SELECT
                COUNT(*)::int AS "count",
                MIN(CASE
                    WHEN r."status" IN ('SENT', 'OPENED', 'CLICKED', 'REPLIED') THEN r."sentAt"
                    ELSE r."startedAt"
                END) AS "oldest"
            FROM "campaign_recipient" r
            INNER JOIN "campaign" c ON c."id" = r."campaignId"
            WHERE c."organizationId" = ${organizationId}
              AND (
                (r."status" IN ('SENT', 'OPENED', 'CLICKED', 'REPLIED') AND r."sentAt" >= ${recentWindowStart})
                OR (r."status" = 'PROCESSING' AND r."startedAt" >= ${recentWindowStart})
              )
        `,
    ]);

    const oldestRecentSubmission = recentSubmissions[0]?.oldest ?? null;
    const perMinuteReset = oldestRecentSubmission
        ? new Date(oldestRecentSubmission.getTime() + 60_000)
        : now;

    return {
        campaignDaily: quota(limits.dailySendLimit, campaignDailyUsed, end),
        campaignPerMinute: quota(
            limits.ratePerMinute,
            recentSubmissions[0]?.count ?? 0,
            perMinuteReset,
        ),
        directSendDaily: quota(envVars.MAILHUB_DEFAULT_DIRECT_SEND_DAILY_LIMIT, directDailyUsed, end),
    };
}

export async function reserveDirectMailboxSend(
    userId: string,
    organizationId: string,
    mailboxId: string,
    now = new Date(),
): Promise<{ reservationId: string; quota: UsageQuota }> {
    const { start, end } = utcDayBounds(now);
    const limit = envVars.MAILHUB_DEFAULT_DIRECT_SEND_DAILY_LIMIT;

    return prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw<Array<{ locked: boolean }>>`
            SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1)) IS NULL AS "locked"
        `;
        const used = await transaction.auditLog.count({
            where: {
                actorUserId: userId,
                action: { in: DIRECT_SEND_ACTIONS },
                createdAt: { gte: start, lt: end },
            },
        });
        assertDirectSendQuotaAvailable(used, limit, end);

        const reservation = await transaction.auditLog.create({
            data: {
                organizationId,
                actorUserId: userId,
                action: DIRECT_SEND_RESERVATION_ACTION,
                entityType: "mailbox",
                entityId: mailboxId,
            },
            select: { id: true },
        });
        return {
            reservationId: reservation.id,
            quota: quota(limit, used + 1, end),
        };
    });
}

export async function completeDirectMailboxSend(
    reservationId: string,
    userId: string,
    organizationId: string,
): Promise<void> {
    const result = await prisma.auditLog.updateMany({
        where: {
            id: reservationId,
            actorUserId: userId,
            organizationId,
            action: DIRECT_SEND_RESERVATION_ACTION,
        },
        data: { action: DIRECT_SEND_COMPLETED_ACTION },
    });
    if (result.count !== 1) {
        throw new AppError(status.INTERNAL_SERVER_ERROR, "Direct-send usage could not be recorded.");
    }
}

export async function releaseDirectMailboxSendReservation(
    reservationId: string,
    userId: string,
    organizationId: string,
): Promise<void> {
    await prisma.auditLog.deleteMany({
        where: {
            id: reservationId,
            actorUserId: userId,
            organizationId,
            action: DIRECT_SEND_RESERVATION_ACTION,
        },
    });
}
