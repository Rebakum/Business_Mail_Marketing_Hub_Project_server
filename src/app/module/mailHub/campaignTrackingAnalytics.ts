import { Prisma } from "../../../../prisma/generated/prisma/client";

export interface CampaignTrackingAnalyticsRow {
    type: "OPEN" | "CLICK";
    total: bigint;
    uniqueRecipients: bigint;
    suspectedBotEvents: bigint;
    eventsFromBouncedRecipients?: bigint;
}

export interface CampaignTrackingAnalyticsScope {
    organizationId: string;
    campaignId?: string;
    createdAt?: {
        start: Date;
        endExclusive: Date;
    };
    campaignStatus?: string;
}

export interface CampaignTrackingAnalyticsSummary {
    opens: { total: number; unique: number; suspectedBot: number };
    clicks: { total: number; unique: number; suspectedBot: number };
    eventsFromBouncedRecipients?: number;
}

export function campaignTrackingAnalyticsQuery(
    scope: CampaignTrackingAnalyticsScope,
    bounceClassification: boolean,
) {
    let filters = Prisma.sql`
        tracking_event."organizationId" = ${scope.organizationId}
        AND campaign."organizationId" = ${scope.organizationId}
    `;
    if (scope.campaignId) {
        filters = Prisma.sql`${filters}
            AND tracking_event."campaignId" = ${scope.campaignId}
        `;
    }
    if (scope.createdAt) {
        filters = Prisma.sql`${filters}
            AND campaign."createdAt" >= ${scope.createdAt.start}
            AND campaign."createdAt" < ${scope.createdAt.endExclusive}
        `;
    }
    if (scope.campaignStatus) {
        filters = Prisma.sql`${filters}
            AND campaign."status" = ${scope.campaignStatus}
        `;
    }

    return Prisma.sql`
        WITH scoped_events AS (
            SELECT
                tracking_event."type",
                tracking_event."recipientId",
                tracking_event."isSuspectedBot",
                EXISTS (
                    SELECT 1
                    FROM "campaign_delivery_event" AS bounce_event
                    WHERE bounce_event."organizationId" = tracking_event."organizationId"
                        AND bounce_event."campaignId" = tracking_event."campaignId"
                        AND bounce_event."recipientId" = tracking_event."recipientId"
                        AND bounce_event."type" = 'BOUNCED'
                        AND bounce_event."sourceVerified" = true
                        AND bounce_event."bounceClass" = 'HARD'
                ) AS "isFromHardBouncedRecipient"
            FROM "campaign_tracking_event" AS tracking_event
            INNER JOIN "campaign" AS campaign
                ON campaign."id" = tracking_event."campaignId"
                AND campaign."organizationId" = tracking_event."organizationId"
            WHERE ${filters}
        )
        SELECT
            "type",
            COUNT(*) FILTER (
                WHERE NOT ${bounceClassification} OR NOT "isFromHardBouncedRecipient"
            )::bigint AS "total",
            COUNT(DISTINCT "recipientId") FILTER (
                WHERE NOT ${bounceClassification} OR NOT "isFromHardBouncedRecipient"
            )::bigint AS "uniqueRecipients",
            COUNT(*) FILTER (
                WHERE "isSuspectedBot"
                    AND (NOT ${bounceClassification} OR NOT "isFromHardBouncedRecipient")
            )::bigint AS "suspectedBotEvents",
            COUNT(*) FILTER (
                WHERE ${bounceClassification} AND "isFromHardBouncedRecipient"
            )::bigint AS "eventsFromBouncedRecipients"
        FROM scoped_events
        GROUP BY "type"
    `;
}

export function summarizeCampaignTrackingAnalytics(
    rows: CampaignTrackingAnalyticsRow[],
): CampaignTrackingAnalyticsSummary {
    const analytics = {
        opens: { total: 0, unique: 0, suspectedBot: 0 },
        clicks: { total: 0, unique: 0, suspectedBot: 0 },
    };
    let eventsFromBouncedRecipients = 0;
    let hasBounceBreakdown = false;
    for (const row of rows) {
        const target = row.type === "OPEN" ? analytics.opens : analytics.clicks;
        target.total += Number(row.total);
        target.unique += Number(row.uniqueRecipients);
        target.suspectedBot += Number(row.suspectedBotEvents);
        if (row.eventsFromBouncedRecipients !== undefined) {
            hasBounceBreakdown = true;
            eventsFromBouncedRecipients += Number(row.eventsFromBouncedRecipients);
        }
    }
    return hasBounceBreakdown
        ? { ...analytics, eventsFromBouncedRecipients }
        : analytics;
}
