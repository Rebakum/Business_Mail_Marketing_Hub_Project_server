import { Prisma } from "../../../../prisma/generated/prisma/client";

export interface CampaignTrackingAnalyticsRow {
    type: "OPEN" | "CLICK";
    total: bigint;
    uniqueRecipients: bigint;
    suspectedBotEvents: bigint;
    eventsFromBouncedRecipients?: bigint;
}

export interface CampaignTrackingAnalyticsScope {
    organizationId?: string;
    campaignId?: string;
    createdAt?: {
        start: Date;
        endExclusive: Date;
    };
    occurredAt?: {
        start: Date;
        endExclusive: Date;
    };
    campaignStatus?: string;
    activeOrganizationsOnly?: boolean;
}

export interface CampaignDeliveryEvidenceScope {
    organizationId: string;
    campaignId?: string;
    createdAt?: {
        start: Date;
        endExclusive: Date;
    };
    campaignStatus?: string;
}

export function campaignDeliveryEvidenceCountsQuery(
    scope: CampaignDeliveryEvidenceScope,
) {
    let campaignFilters = Prisma.sql`campaign."organizationId" = ${scope.organizationId}`;
    if (scope.campaignId) {
        campaignFilters = Prisma.sql`${campaignFilters}
            AND campaign."id" = ${scope.campaignId}
        `;
    }
    if (scope.createdAt) {
        campaignFilters = Prisma.sql`${campaignFilters}
            AND campaign."createdAt" >= ${scope.createdAt.start}
            AND campaign."createdAt" < ${scope.createdAt.endExclusive}
        `;
    }
    if (scope.campaignStatus) {
        campaignFilters = Prisma.sql`${campaignFilters}
            AND campaign."status" = ${scope.campaignStatus}
        `;
    }

    return Prisma.sql`
        WITH recipient_evidence AS (
            SELECT
                recipient."id",
                recipient."sentAt",
                recipient."status",
                recipient."deliveryStatus",
                (
                    recipient."sentAt" IS NOT NULL
                    OR EXISTS (
                        SELECT 1
                        FROM "campaign_delivery_event" AS accepted_event
                        WHERE accepted_event."organizationId" = campaign."organizationId"
                                AND accepted_event."campaignId" = campaign."id"
                            AND accepted_event."recipientId" = recipient."id"
                            AND accepted_event."type" = 'SMTP_ACCEPTED'
                            AND accepted_event."source" = 'SMTP'
                            AND accepted_event."sourceVerified" = true
                    )
                ) AS "everAccepted",
                EXISTS (
                    SELECT 1
                    FROM "campaign_tracking_event" AS tracking_event
                    WHERE tracking_event."organizationId" = campaign."organizationId"
                        AND tracking_event."campaignId" = campaign."id"
                        AND tracking_event."recipientId" = recipient."id"
                        AND tracking_event."type" IN ('OPEN', 'CLICK')
                        AND tracking_event."isSuspectedBot" = false
                ) AS "hasReachedSignal",
                EXISTS (
                    SELECT 1
                    FROM "campaign_delivery_event" AS bounce_event
                    WHERE bounce_event."organizationId" = campaign."organizationId"
                        AND bounce_event."campaignId" = campaign."id"
                        AND bounce_event."recipientId" = recipient."id"
                        AND bounce_event."type" = 'BOUNCED'
                        AND bounce_event."sourceVerified" = true
                ) AS "hasVerifiedBounce",
                EXISTS (
                    SELECT 1
                    FROM "campaign_delivery_event" AS failed_event
                    WHERE failed_event."organizationId" = campaign."organizationId"
                        AND failed_event."campaignId" = campaign."id"
                        AND failed_event."recipientId" = recipient."id"
                        AND failed_event."type" = 'FAILED'
                ) AS "hasFailedEvent"
            FROM "campaign_recipient" AS recipient
            INNER JOIN "campaign" AS campaign
                ON campaign."id" = recipient."campaignId"
            WHERE ${campaignFilters}
        ),
        recipient_buckets AS (
            SELECT
                *,
                CASE
                    WHEN "hasVerifiedBounce"
                        OR "hasFailedEvent"
                        OR "status" IN ('FAILED', 'BOUNCED')
                        OR "deliveryStatus" IN ('FAILED', 'BOUNCED')
                        THEN 'BOUNCED_FAILED'
                    WHEN "hasReachedSignal" THEN 'REACHED'
                    ELSE 'OTHER'
                END AS "bucket"
            FROM recipient_evidence
        )
        SELECT
            COUNT(DISTINCT "id") FILTER (
                WHERE "everAccepted"
            )::bigint AS "sentTotal",
            COUNT(DISTINCT "id") FILTER (
                WHERE "bucket" = 'REACHED'
            )::bigint AS "reached"
        FROM recipient_buckets
    `;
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
    let filters = Prisma.sql`TRUE`;
    if (scope.organizationId) {
        filters = Prisma.sql`${filters}
            AND tracking_event."organizationId" = ${scope.organizationId}
            AND campaign."organizationId" = ${scope.organizationId}
        `;
    }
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
    if (scope.occurredAt) {
        filters = Prisma.sql`${filters}
            AND tracking_event."occurredAt" >= ${scope.occurredAt.start}
            AND tracking_event."occurredAt" < ${scope.occurredAt.endExclusive}
        `;
    }
    if (scope.campaignStatus) {
        filters = Prisma.sql`${filters}
            AND campaign."status" = ${scope.campaignStatus}
        `;
    }
    if (scope.activeOrganizationsOnly) {
        filters = Prisma.sql`${filters}
            AND EXISTS (
                SELECT 1
                FROM "organization" AS active_organization
                WHERE active_organization."id" = campaign."organizationId"
                    AND active_organization."isDeleted" = false
            )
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
