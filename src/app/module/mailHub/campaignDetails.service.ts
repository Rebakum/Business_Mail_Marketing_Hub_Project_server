import { AppError } from "@/app/errorHelpers/AppError";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import status from "http-status";
import { envVars } from "@/app/config/env";
import { prisma } from "@/app/lib/prisma";
import { signCursor, verifySignedCursor } from "@/app/lib/signedCursor";
import { MAX_CAMPAIGN_RECIPIENT_ATTEMPTS } from "./mailMarketing.limits";
import { resolveCampaignSendLimits } from "./mailHubSendLimits";
import { campaignDeliveryEventSummary } from "./campaignDeliveryEvents.service";
import { isValidCampaignEmail } from "./campaignSnapshot";
import { campaignDeliveryCapabilities } from "./mailMarketing.service";
import { campaignEngagementRates } from "./campaignMetrics";
import {
    campaignDeliveryEvidenceCountsQuery,
    campaignTrackingAnalyticsQuery,
    summarizeCampaignTrackingAnalytics,
    type CampaignTrackingAnalyticsRow,
} from "./campaignTrackingAnalytics";

export { summarizeCampaignTrackingAnalytics } from "./campaignTrackingAnalytics";
export type { CampaignTrackingAnalyticsRow } from "./campaignTrackingAnalytics";

const QUEUED_STATUSES = ["PENDING", "QUEUED", "PROCESSING", "RETRYING"] as const;
const SUBMITTED_STATUSES = ["SENT", "OPENED", "CLICKED", "REPLIED"] as const;
const FAILED_STATUSES = ["FAILED", "BOUNCED"] as const;
const DELIVERY_STATUSES = [
    "UNKNOWN",
    "SMTP_ACCEPTED",
    "DELIVERED",
    "BOUNCED",
    "FAILED",
    "DSN_REPORTED_DELIVERED",
    "PROVIDER_VERIFIED_DELIVERED",
    "DELAYED",
] as const;

export type CampaignRecipientGroup = "queued" | "submitted" | "failed" | "skipped" | "canceled";
export type CampaignRecipientFilter = Exclude<CampaignRecipientGroup, "canceled"> | "bounced";

export function mapCampaignRecipientStatus(
    internalStatus: string,
    lastErrorCode: string | null,
): CampaignRecipientGroup {
    if ((SUBMITTED_STATUSES as readonly string[]).includes(internalStatus)) return "submitted";
    if ((FAILED_STATUSES as readonly string[]).includes(internalStatus)) return "failed";
    if ((QUEUED_STATUSES as readonly string[]).includes(internalStatus)) return "queued";
    if (internalStatus === "UNSUBSCRIBED" && lastErrorCode === "SUPPRESSED") return "skipped";
    if (internalStatus === "CANCELED") return "canceled";
    return "skipped";
}

export function isManualRetryEligible(input: {
    campaignStatus: string;
    recipientStatus: string;
    attemptCount: number;
    lastErrorCode: string | null;
    contactStatus: string;
    marketingConsentAt: Date | null;
    suppressed: boolean;
}): boolean {
    return input.campaignStatus !== "CANCELED" &&
        input.recipientStatus === "FAILED" &&
        (input.lastErrorCode === "TRANSIENT" || input.lastErrorCode === "RATE_LIMIT") &&
        input.attemptCount < MAX_CAMPAIGN_RECIPIENT_ATTEMPTS &&
        input.contactStatus === "ACTIVE" &&
        input.marketingConsentAt !== null &&
        !input.suppressed;
}

export interface CampaignRecipientRecord {
    id: string;
    status: string;
    deliveryStatus: string;
    deliveryStatusAt: Date | null;
    attemptCount: number;
    lastErrorCode: string | null;
    sentAt: Date | null;
    openedAt: Date | null;
    providerMessageId: string | null;
    nextRetryAt?: Date | null;
    eligibleForManualRetry?: boolean;
    contact: { email: string; emailVerifiedAt?: Date | null };
    deliveryAttempts?: Array<{
        id?: string;
        attemptNumber: number;
        status: string;
        errorCode: string | null;
        providerResponseCode: string | null;
        providerMessage: string | null;
        createdAt: Date;
        submittedAt?: Date | null;
    }>;
    deliveryEvents?: Array<{
        id?: string;
        type: "SMTP_ACCEPTED" | "DELIVERED" | "DSN_REPORTED_DELIVERED" |
            "PROVIDER_VERIFIED_DELIVERED" | "DELAYED" | "BOUNCED" | "FAILED" | "UNKNOWN";
        sourceVerified: boolean;
        correlationVerified?: boolean;
        originAuthenticated?: boolean;
        source?: "SMTP" | "WEBHOOK" | "DSN" | "IMAP" | "PROVIDER_API";
        bounceClass: "HARD" | "SOFT" | "UNKNOWN" | null;
        enhancedStatus?: string | null;
        diagnosticMessage?: string | null;
        occurredAt: Date | null;
    }>;
    trackingEvents?: Array<{
        id?: string;
        type: "OPEN" | "CLICK";
        occurredAt: Date;
        isSuspectedBot: boolean;
    }>;
}

export function campaignBounceReason(event: {
    enhancedStatus?: string | null;
    diagnosticMessage?: string | null;
}): string {
    const diagnostic = `${event.enhancedStatus ?? ""} ${event.diagnosticMessage ?? ""}`.toLowerCase();
    if (/\b5\.1\.1\b/.test(diagnostic)) return "Address does not exist";
    if (/\b(?:5|4)\.2\.2\b/.test(diagnostic)) return "Mailbox full";
    if (
        /\b5\.1\.2\b/.test(diagnostic) ||
        /\b(?:no such|unknown|invalid)\s+domain\b/.test(diagnostic) ||
        /\bdomain\b.{0,40}\b(?:not found|does not exist|doesn't exist|unknown)\b/.test(diagnostic)
    ) return "Domain not found";
    return "Delivery rejected";
}

export function shouldShowNoBounceReported(
    recipient: Pick<CampaignRecipientRecord, "status" | "deliveryStatus" | "sentAt" | "deliveryEvents">,
    now: Date,
    thresholdMinutes = envVars.MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES,
): boolean {
    return recipient.status !== "FAILED" &&
        recipient.status !== "BOUNCED" &&
        recipient.deliveryStatus === "SMTP_ACCEPTED" &&
        recipient.deliveryEvents?.[0]?.type === "SMTP_ACCEPTED" &&
        recipient.sentAt !== null &&
        now.getTime() - recipient.sentAt.getTime() >= thresholdMinutes * 60_000 &&
        !recipient.deliveryEvents?.some((event) =>
            (event.type === "BOUNCED" && event.sourceVerified) || event.type === "FAILED"
        );
}

export function toPublicCampaignRecipient(recipient: CampaignRecipientRecord, now = new Date()) {
    const latestEvent = recipient.deliveryEvents?.[0];
    const deliveryTimeline = [
        ...(recipient.deliveryAttempts ?? []).flatMap((attempt, index) => {
            const attemptEvents: Array<{
                id: string;
                type: "SUBMITTED" | "FAILED";
                occurredAt: Date;
                source: "SMTP" | "ATTEMPT";
                sourceVerified: boolean;
                correlationVerified: boolean;
                originAuthenticated: boolean;
                isSuspectedBot: boolean;
            }> = [];
            if (attempt.submittedAt) {
                attemptEvents.push({
                    id: attempt.id ?? `attempt-${attempt.attemptNumber}-${index}`,
                    type: "SUBMITTED" as const,
                    occurredAt: attempt.submittedAt,
                    source: "SMTP" as const,
                    sourceVerified: false,
                    correlationVerified: false,
                    originAuthenticated: false,
                    isSuspectedBot: false,
                });
            }
            if (attempt.status === "FAILED" || attempt.status === "RETRYING") {
                attemptEvents.push({
                    id: `${attempt.id ?? `attempt-${attempt.attemptNumber}-${index}`}-failure`,
                    type: "FAILED" as const,
                    occurredAt: attempt.createdAt,
                    source: "ATTEMPT" as const,
                    sourceVerified: false,
                    correlationVerified: false,
                    originAuthenticated: false,
                    isSuspectedBot: false,
                });
            }
            return attemptEvents;
        }),
        ...(recipient.deliveryEvents ?? []).flatMap((event, index) =>
            event.occurredAt
                ? [{
                    id: event.id ?? `delivery-${index}`,
                    type: event.type,
                    occurredAt: event.occurredAt,
                    source: event.source ?? null,
                    sourceVerified: event.sourceVerified,
                    correlationVerified: event.correlationVerified ?? false,
                    originAuthenticated: event.originAuthenticated ?? false,
                    isSuspectedBot: false,
                }]
                : []),
        ...(recipient.trackingEvents ?? []).map((event, index) => ({
            id: event.id ?? `tracking-${index}`,
            type: event.type === "OPEN" ? "OPENED" as const : "CLICKED" as const,
            occurredAt: event.occurredAt,
            source: "TRACKING" as const,
            sourceVerified: false,
            correlationVerified: false,
            originAuthenticated: false,
            isSuspectedBot: event.isSuspectedBot,
        })),
    ].sort((left, right) =>
        left.occurredAt.getTime() - right.occurredAt.getTime() ||
        left.id.localeCompare(right.id));
    const showNoBounceReported = campaignDeliveryCapabilities.bounceClassification &&
        shouldShowNoBounceReported(recipient, now);
    return {
        id: recipient.id,
        email: recipient.contact.email,
        emailFormatValid: isValidCampaignEmail(recipient.contact.email),
        emailOwnershipVerifiedAt: recipient.contact.emailVerifiedAt?.toISOString() ?? null,
        status: mapCampaignRecipientStatus(recipient.status, recipient.lastErrorCode),
        deliveryStatus: recipient.deliveryStatus,
        deliveryStatusAt: recipient.deliveryStatusAt?.toISOString() ?? null,
        latestDeliveryEvent: latestEvent
            ? {
                type: latestEvent.type,
                summary: latestEvent.type === "BOUNCED"
                    ? !campaignDeliveryCapabilities.bounceClassification
                        ? "Not available"
                        : `Bounced (${latestEvent.bounceClass === "SOFT" ? "soft" : "hard"}): ${campaignBounceReason(latestEvent)}`
                    : showNoBounceReported
                        ? "No bounce reported"
                        : campaignDeliveryEventSummary({
                            ...latestEvent,
                            correlationVerified: latestEvent.correlationVerified,
                            originAuthenticated: latestEvent.originAuthenticated,
                        }),
                occurredAt: latestEvent.occurredAt?.toISOString() ?? null,
                source: latestEvent.source ?? null,
                sourceVerified: latestEvent.sourceVerified,
                correlationVerified: latestEvent.correlationVerified ?? false,
                originAuthenticated: latestEvent.originAuthenticated ?? false,
            }
            : null,
        attemptCount: recipient.attemptCount,
        lastErrorCode: recipient.lastErrorCode,
        sentAt: recipient.sentAt?.toISOString() ?? null,
        openedAt: recipient.openedAt?.toISOString() ?? null,
        providerMessageId: recipient.providerMessageId,
        nextRetryAt: recipient.nextRetryAt?.toISOString() ?? null,
        eligibleForManualRetry: recipient.eligibleForManualRetry ?? false,
        deliveryAttempts: recipient.deliveryAttempts?.map((attempt) => ({
            ...attempt,
            createdAt: attempt.createdAt.toISOString(),
            submittedAt: attempt.submittedAt?.toISOString() ?? null,
        })) ?? [],
        deliveryTimeline: deliveryTimeline.map((event) => ({
            ...event,
            occurredAt: event.occurredAt.toISOString(),
        })),
    };
}

function appError(code: number, message: string): AppError {
    return new AppError(code, message);
}

function cursorKey(): string {
    const key = envVars.MAILHUB_CURSOR_SIGNING_KEY;
    if (!key || Buffer.byteLength(key) < 32) {
        throw appError(status.SERVICE_UNAVAILABLE, "Campaign pagination is not configured.");
    }
    return key;
}

interface CampaignRecipientCursor {
    version: 1;
    organizationId: string;
    campaignId: string;
    filter: CampaignRecipientFilter | null;
    lastId: string;
}

export function parseCampaignRecipientCursor(
    raw: string,
    organizationId: string,
    campaignId: string,
    filter: CampaignRecipientFilter | undefined,
    key = cursorKey(),
): CampaignRecipientCursor {
    const payload = verifySignedCursor(raw, key, "Campaign recipient cursor is invalid or expired.");
    if (
        payload === null ||
        typeof payload !== "object" ||
        !("version" in payload) ||
        !("organizationId" in payload) ||
        !("campaignId" in payload) ||
        !("filter" in payload) ||
        !("lastId" in payload) ||
        payload.version !== 1 ||
        payload.organizationId !== organizationId ||
        payload.campaignId !== campaignId ||
        payload.filter !== (filter ?? null) ||
        typeof payload.lastId !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(payload.lastId)
    ) {
        throw appError(status.BAD_REQUEST, "Campaign recipient cursor is invalid or expired.");
    }
    return payload as CampaignRecipientCursor;
}

export function createCampaignRecipientPage<T extends { id: string }>(
    records: T[],
    limit: number,
    context: Omit<CampaignRecipientCursor, "lastId">,
    key: string,
) {
    const hasMore = records.length > limit;
    const items = records.slice(0, limit);
    const last = items.at(-1);
    return {
        items,
        nextCursor: hasMore && last
            ? signCursor({ ...context, lastId: last.id } satisfies CampaignRecipientCursor, key)
            : null,
    };
}

type CampaignRecipientQueryOperation =
    | "campaign.findFirst"
    | "campaignRecipient.findMany"
    | "campaignRecipient.project";

interface CampaignRecipientQueryFailureContext {
    requestId?: string;
    organizationId: string;
    campaignId: string;
    operation: CampaignRecipientQueryOperation;
}

type CampaignRecipientQueryFailureLogger = (
    message: string,
    metadata: {
        requestId: string;
        organizationId: string;
        campaignId: string;
        prismaErrorCode: string;
        model: string;
        column: string;
        operation: CampaignRecipientQueryOperation;
    },
) => void;

function safeDiagnosticId(value: string | undefined): string {
    return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
        ? value
        : "unavailable";
}

function safeSchemaIdentifier(value: unknown): string {
    return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(value)
        ? value
        : "unknown";
}

export function campaignRecipientQueryFailure(
    error: unknown,
    context: CampaignRecipientQueryFailureContext,
    log: CampaignRecipientQueryFailureLogger = (message, metadata) => console.error(message, metadata),
): AppError {
    const knownPrismaError = error instanceof Prisma.PrismaClientKnownRequestError;
    const metadata = knownPrismaError ? error.meta as Record<string, unknown> | undefined : undefined;
    const adapter = metadata?.driverAdapterError as Record<string, unknown> | undefined;
    const cause = adapter?.cause as Record<string, unknown> | undefined;
    const model = safeSchemaIdentifier(metadata?.modelName);
    const column = safeSchemaIdentifier(cause?.column ?? metadata?.column_name ?? metadata?.column);
    const prismaErrorCode = knownPrismaError && /^P\d{4}$/.test(error.code)
        ? error.code
        : "UNKNOWN";

    log("Campaign recipients could not be retrieved.", {
        requestId: safeDiagnosticId(context.requestId),
        organizationId: safeDiagnosticId(context.organizationId),
        campaignId: safeDiagnosticId(context.campaignId),
        prismaErrorCode,
        model,
        column,
        operation: context.operation,
    });

    return new AppError(
        status.INTERNAL_SERVER_ERROR,
        "Campaign recipients could not be retrieved.",
        "",
        error,
    );
}

export async function listCampaignRecipients(
    organizationId: string,
    campaignId: string,
    input: { status?: CampaignRecipientFilter; cursor?: string; limit: number },
    requestId?: string,
) {
    let operation: CampaignRecipientQueryOperation = "campaign.findFirst";
    try {
        const campaign = await prisma.campaign.findFirst({
            where: { id: campaignId, organizationId },
            select: { id: true, status: true },
        });
        if (!campaign) throw appError(status.NOT_FOUND, "Campaign not found.");

        const cursor = input.cursor
            ? parseCampaignRecipientCursor(input.cursor, organizationId, campaignId, input.status)
            : undefined;
        const statuses = input.status === "queued"
            ? [...QUEUED_STATUSES]
            : input.status === "submitted"
                ? [...SUBMITTED_STATUSES]
                : input.status === "failed"
                    ? ["FAILED" as const]
                    : undefined;
        const where: Prisma.CampaignRecipientWhereInput = {
            campaignId,
            campaign: { organizationId },
            ...(statuses ? { status: { in: statuses } } : {}),
            ...(input.status === "bounced"
                ? {
                    OR: [
                        { deliveryStatus: "BOUNCED" },
                        { deliveryEvents: { some: { type: "BOUNCED", sourceVerified: true } } },
                    ],
                }
                : {}),
            ...(input.status === "skipped"
                ? { status: "UNSUBSCRIBED" as const, lastErrorCode: "SUPPRESSED" }
                : {}),
            ...(cursor ? { id: { gt: cursor.lastId } } : {}),
        };
        operation = "campaignRecipient.findMany";
        const recipients = await prisma.campaignRecipient.findMany({
            where,
            orderBy: { id: "asc" },
            take: input.limit + 1,
            select: {
                id: true,
                status: true,
                deliveryStatus: true,
                deliveryStatusAt: true,
                attemptCount: true,
                lastErrorCode: true,
                sentAt: true,
                openedAt: true,
                providerMessageId: true,
                outbox: { select: { availableAt: true, status: true } },
                contact: {
                    select: {
                        email: true,
                        status: true,
                        emailVerifiedAt: true,
                        marketingConsentAt: true,
                        suppressions: {
                            where: { organizationId },
                            select: { id: true },
                        },
                    },
                },
                deliveryAttempts: {
                    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                    select: {
                        id: true,
                        attemptNumber: true,
                        status: true,
                        errorCode: true,
                        providerResponseCode: true,
                        providerMessage: true,
                        createdAt: true,
                        submittedAt: true,
                    },
                },
                deliveryEvents: {
                    orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
                    select: {
                        id: true,
                        type: true,
                        source: true,
                        sourceVerified: true,
                        correlationVerified: true,
                        originAuthenticated: true,
                        bounceClass: true,
                        enhancedStatus: true,
                        diagnosticMessage: true,
                        occurredAt: true,
                    },
                },
                trackingEvents: {
                    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
                    select: {
                        id: true,
                        type: true,
                        occurredAt: true,
                        isSuspectedBot: true,
                    },
                },
            },
        });
        operation = "campaignRecipient.project";
        const page = createCampaignRecipientPage(
            recipients,
            input.limit,
            {
                version: 1,
                organizationId,
                campaignId,
                filter: input.status ?? null,
            },
            cursorKey(),
        );
        return {
            items: page.items.map((recipient) => toPublicCampaignRecipient({
                ...recipient,
                nextRetryAt: recipient.status === "RETRYING" && recipient.outbox?.status === "PUBLISHED"
                    ? recipient.outbox.availableAt
                    : null,
                eligibleForManualRetry: isManualRetryEligible({
                    campaignStatus: campaign.status,
                    recipientStatus: recipient.status,
                    attemptCount: recipient.attemptCount,
                    lastErrorCode: recipient.lastErrorCode,
                    contactStatus: recipient.contact.status,
                    marketingConsentAt: recipient.contact.marketingConsentAt,
                    suppressed: recipient.contact.suppressions.length > 0,
                }),
            })),
            nextCursor: page.nextCursor,
        };
    } catch (error) {
        if (error instanceof AppError) throw error;
        throw campaignRecipientQueryFailure(error, {
            requestId,
            organizationId,
            campaignId,
            operation,
        });
    }
}

function countStatus(
    counts: Array<{ status: string; _count: { _all: number } }>,
    statuses: readonly string[],
): number {
    return counts.reduce(
        (total, row) => total + (statuses.includes(row.status) ? row._count._all : 0),
        0,
    );
}

export async function getCampaignSummary(organizationId: string, campaignId: string) {
    try {
        const campaign = await prisma.campaign.findFirst({
            where: { id: campaignId, organizationId },
            select: {
                id: true,
                name: true,
                status: true,
                createdAt: true,
                startedAt: true,
                completedAt: true,
                mailbox: { select: { email: true } },
                selectedLists: { select: { listId: true } },
                skippedCount: true,
            },
        });
        if (!campaign) throw appError(status.NOT_FOUND, "Campaign not found.");

        const likelyDeliveredCutoff = new Date(
            Date.now() - envVars.MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES * 60_000,
        );
        const [
            recipientCount,
            grouped,
            deliveryGrouped,
            likelyDeliveryGrouped,
            deliveryEvidenceCounts,
            settings,
            customerMembership,
            dailyLimitDelay,
            retryDelay,
            eligibleManualRetry,
            trackingRows,
            unsubscribeCount,
            bouncedRecipientCount,
            failedWithoutBounceCount,
            hardBouncedRecipientCount,
        ] = await Promise.all([
            prisma.campaignRecipient.count({ where: { campaignId, campaign: { organizationId } } }),
            prisma.campaignRecipient.groupBy({
                by: ["status"],
                where: { campaignId, campaign: { organizationId } },
                _count: { _all: true },
            }),
            prisma.campaignRecipient.groupBy({
                by: ["deliveryStatus"],
                where: { campaignId, campaign: { organizationId } },
                _count: { _all: true },
            }),
            campaignDeliveryCapabilities.bounceClassification
                ? prisma.$queryRaw<Array<{ likelyDelivered: bigint; pending: bigint }>>`
                    SELECT
                        COUNT(*) FILTER (
                            WHERE recipient."sentAt" <= ${likelyDeliveredCutoff}
                        )::bigint AS "likelyDelivered",
                        COUNT(*) FILTER (
                            WHERE recipient."sentAt" > ${likelyDeliveredCutoff}
                        )::bigint AS "pending"
                    FROM "campaign_recipient" AS recipient
                    INNER JOIN "campaign" AS campaign
                        ON campaign."id" = recipient."campaignId"
                    WHERE recipient."campaignId" = ${campaignId}
                        AND campaign."organizationId" = ${organizationId}
                        AND recipient."deliveryStatus" = 'SMTP_ACCEPTED'
                        AND recipient."sentAt" IS NOT NULL
                        AND recipient."status" NOT IN ('FAILED', 'BOUNCED')
                        AND NOT EXISTS (
                            SELECT 1
                            FROM "campaign_delivery_event" AS delivery_event
                            WHERE delivery_event."organizationId" = ${organizationId}
                                AND delivery_event."campaignId" = ${campaignId}
                                AND delivery_event."recipientId" = recipient."id"
                                AND (
                                    delivery_event."type" = 'FAILED'
                                    OR (delivery_event."type" = 'BOUNCED' AND delivery_event."sourceVerified" = true)
                                )
                        )
                        AND NOT EXISTS (
                            SELECT 1
                            FROM "campaign_tracking_event" AS tracking_event
                            WHERE tracking_event."organizationId" = ${organizationId}
                                AND tracking_event."campaignId" = ${campaignId}
                                AND tracking_event."recipientId" = recipient."id"
                                AND tracking_event."type" IN ('OPEN', 'CLICK')
                                AND tracking_event."isSuspectedBot" = false
                        )
                `
                : Promise.resolve([{ likelyDelivered: 0n, pending: 0n }]),
            prisma.$queryRaw<Array<{ sentTotal: bigint; reached: bigint }>>(
                campaignDeliveryEvidenceCountsQuery({ organizationId, campaignId }),
            ),
            prisma.mailHubSettings.findUnique({
                where: { organizationId },
                select: { dailySendLimit: true, ratePerMinute: true },
            }),
            prisma.membership.findFirst({
                where: {
                    organizationId,
                    removedAt: null,
                    user: {
                        OR: [
                            { accountType: "CUSTOMER" },
                            { accountType: "STAFF", platformRole: "SUPER_ADMIN" },
                        ],
                    },
                },
                select: { id: true },
            }),
            prisma.campaignOutbox.findFirst({
                where: {
                    campaignId,
                    campaign: { organizationId },
                    status: "PUBLISHED",
                    lastErrorCode: "DAILY_LIMIT_DELAY",
                    availableAt: { gt: new Date() },
                },
                orderBy: { availableAt: "desc" },
                select: { availableAt: true },
            }),
            prisma.campaignOutbox.findFirst({
                where: {
                    campaignId,
                    campaign: { organizationId },
                    status: "PUBLISHED",
                    lastErrorCode: "DELIVERY_RETRY",
                    availableAt: { gt: new Date() },
                },
                orderBy: { availableAt: "asc" },
                select: { availableAt: true },
            }),
            prisma.campaignRecipient.count({
                where: {
                    campaignId,
                    campaign: { organizationId },
                    status: "FAILED",
                    lastErrorCode: { in: ["TRANSIENT", "RATE_LIMIT"] },
                    attemptCount: { lt: MAX_CAMPAIGN_RECIPIENT_ATTEMPTS },
                    contact: {
                        organizationId,
                        status: "ACTIVE",
                        marketingConsentAt: { not: null },
                        suppressions: { none: { organizationId } },
                    },
                },
            }),
            prisma.$queryRaw<CampaignTrackingAnalyticsRow[]>(
                campaignTrackingAnalyticsQuery(
                    { organizationId, campaignId },
                    campaignDeliveryCapabilities.bounceClassification,
                ),
            ),
            prisma.unsubscribeToken.count({
                where: {
                    organizationId,
                    usedAt: { not: null },
                    campaignRecipient: {
                        campaignId,
                        campaign: { organizationId },
                    },
                },
            }),
            campaignDeliveryCapabilities.bounceClassification
                ? prisma.campaignRecipient.count({
                    where: {
                        campaignId,
                        campaign: { organizationId },
                        deliveryEvents: { some: { type: "BOUNCED", sourceVerified: true } },
                    },
                })
                : Promise.resolve(0),
            campaignDeliveryCapabilities.bounceClassification
                ? prisma.campaignRecipient.count({
                    where: {
                        campaignId,
                        campaign: { organizationId },
                        deliveryStatus: "FAILED",
                        deliveryEvents: {
                            none: { type: "BOUNCED", sourceVerified: true },
                        },
                    },
                })
                : Promise.resolve(0),
            campaignDeliveryCapabilities.bounceClassification
                ? prisma.campaignRecipient.count({
                    where: {
                        campaignId,
                        campaign: { organizationId },
                        deliveryEvents: {
                            some: { type: "BOUNCED", sourceVerified: true, bounceClass: "HARD" },
                        },
                    },
                })
                : Promise.resolve(0),
        ]);
        let skipped = campaign.skippedCount ?? 0;
        let eligible = recipientCount;
        if (campaign.skippedCount === null && campaign.selectedLists.length > 0) {
            const listIds = campaign.selectedLists.map(({ listId }) => listId);
            const [targetCount, eligibleCount] = await prisma.$transaction([
                prisma.contact.count({
                    where: {
                        organizationId,
                        status: { not: "ARCHIVED" },
                        listMemberships: { some: { listId: { in: listIds } } },
                    },
                }),
                prisma.contact.count({
                    where: {
                        organizationId,
                        status: "ACTIVE",
                        marketingConsentAt: { not: null },
                        listMemberships: { some: { listId: { in: listIds } } },
                        suppressions: { none: { organizationId } },
                    },
                }),
            ]);
            skipped = Math.max(0, targetCount - eligibleCount);
            if (recipientCount === 0) eligible = eligibleCount;
        }

        const queued = countStatus(grouped, QUEUED_STATUSES);
        const retrying = countStatus(grouped, ["RETRYING"]);
        const submitted = countStatus(grouped, SUBMITTED_STATUSES);
        const failed = countStatus(grouped, FAILED_STATUSES);
        const skippedRows = countStatus(grouped, ["UNSUBSCRIBED"]);
        const canceled = countStatus(grouped, ["CANCELED"]);
        const deliveryStatuses = Object.fromEntries(
            DELIVERY_STATUSES.map((deliveryStatus) => [
                deliveryStatus,
                deliveryGrouped.find((item) => item.deliveryStatus === deliveryStatus)?._count._all ?? 0,
            ]),
        );
        if (campaignDeliveryCapabilities.bounceClassification) {
            deliveryStatuses.BOUNCED = bouncedRecipientCount;
            deliveryStatuses.FAILED = failedWithoutBounceCount;
        }
        const likelyDeliveryCounts = likelyDeliveryGrouped[0] ?? { likelyDelivered: 0n, pending: 0n };
        const deliveryEvidence = deliveryEvidenceCounts[0] ?? { sentTotal: 0n, reached: 0n };
        const sendLimits = resolveCampaignSendLimits(
            settings,
            customerMembership !== null,
            {
                customerDailySendLimit: envVars.MAILHUB_DEFAULT_DAILY_SEND_LIMIT,
                customerRatePerMinute: envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
                staffRatePerMinute: envVars.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? 60,
            },
        );
        return {
            id: campaign.id,
            name: campaign.name,
            status: campaign.status,
            sender: campaign.mailbox?.email ?? "No mailbox",
            createdAt: campaign.createdAt.toISOString(),
            startedAt: campaign.startedAt?.toISOString() ?? null,
            completedAt: campaign.completedAt?.toISOString() ?? null,
            ratePerMinute: sendLimits.ratePerMinute,
            dailySendLimit: sendLimits.dailySendLimit,
            dailyLimitDelayUntil: dailyLimitDelay?.availableAt.toISOString() ?? null,
            nextRetryAt: retryDelay?.availableAt.toISOString() ?? null,
            counts: {
                total: recipientCount,
                eligible,
                queued,
                retrying,
                submitted,
                failed,
                eligibleManualRetry,
                skipped: skipped + skippedRows,
                canceled,
                sentTotal: Number(deliveryEvidence.sentTotal),
                reached: Number(deliveryEvidence.reached),
                likelyDelivered: Number(likelyDeliveryCounts.likelyDelivered),
                likelyDeliveryPending: Number(likelyDeliveryCounts.pending),
                deliveryStatuses,
            },
            likelyDeliveredAfterMinutes: envVars.MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES,
            capabilities: campaignDeliveryCapabilities,
            tracking: {
                ...(() => {
                    const analytics = summarizeCampaignTrackingAnalytics(trackingRows);
                    return campaignDeliveryCapabilities.bounceClassification
                        ? {
                            ...analytics,
                            engagementRates: campaignEngagementRates(
                                analytics.opens.unique,
                                analytics.clicks.unique,
                                submitted,
                                hardBouncedRecipientCount,
                            ),
                            eventsFromBouncedRecipients: "eventsFromBouncedRecipients" in analytics
                                ? analytics.eventsFromBouncedRecipients
                                : 0,
                        }
                        : { opens: analytics.opens, clicks: analytics.clicks };
                })(),
                unsubscribes: unsubscribeCount,
            },
        };
    } catch (error) {
        if (error instanceof AppError) throw error;
        throw appError(status.INTERNAL_SERVER_ERROR, "Campaign summary could not be retrieved.");
    }
}

export interface CampaignRetryRecipient {
    id: string;
    attemptCount: number;
}

export interface CampaignRetryTransaction {
    findCampaign(organizationId: string, campaignId: string): Promise<{ id: string; status: string; createdById: string } | null>;
    findRetryableRecipients(organizationId: string, campaignId: string, maxAttempts: number, recipientId?: string): Promise<CampaignRetryRecipient[]>;
    claimRecipient(organizationId: string, campaignId: string, recipient: CampaignRetryRecipient, maxAttempts: number): Promise<boolean>;
    resetOutbox(organizationId: string, campaignId: string, recipientId: string, nextAttempt: number): Promise<void>;
    resumeCampaign(organizationId: string, campaignId: string): Promise<boolean>;
}

export interface CampaignRetryDatabase {
    transaction<T>(
        organizationId: string,
        campaignId: string,
        operation: (transaction: CampaignRetryTransaction) => Promise<T>,
    ): Promise<T>;
}

export function createRetryFailedCampaignService(database: CampaignRetryDatabase) {
    return async (organizationId: string, campaignId: string, recipientId?: string): Promise<{ retried: number; createdById: string }> => {
        try {
            return await database.transaction(organizationId, campaignId, async (transaction) => {
                const campaign = await transaction.findCampaign(organizationId, campaignId);
                if (!campaign) throw appError(status.NOT_FOUND, "Campaign not found.");
                if (campaign.status === "CANCELED") {
                    throw appError(status.CONFLICT, "Canceled campaigns cannot be retried.");
                }
                const candidates = await transaction.findRetryableRecipients(
                    organizationId,
                    campaignId,
                    MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
                    recipientId,
                );
                let retried = 0;
                for (const recipient of candidates) {
                    const claimed = await transaction.claimRecipient(
                        organizationId,
                        campaignId,
                        recipient,
                        MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
                    );
                    if (!claimed) continue;
                    await transaction.resetOutbox(
                        organizationId,
                        campaignId,
                        recipient.id,
                        recipient.attemptCount + 1,
                    );
                    retried += 1;
                }
                if (retried === 0) throw appError(status.CONFLICT, "No failed recipients are eligible for retry.");
                if (!await transaction.resumeCampaign(organizationId, campaignId)) {
                    throw appError(status.CONFLICT, "Canceled campaigns cannot be retried.");
                }
                return { retried, createdById: campaign.createdById };
            });
        } catch (error) {
            if (error instanceof AppError) throw error;
            throw appError(status.INTERNAL_SERVER_ERROR, "Failed recipients could not be queued for retry.");
        }
    };
}

const retryFailedCampaign = createRetryFailedCampaignService({
    transaction: (organizationId, campaignId, operation) => prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw<Array<{ locked: boolean }>>`
            SELECT pg_advisory_xact_lock(hashtextextended(${campaignId}, 0)) IS NULL AS "locked"
        `;
        return operation({
        findCampaign: (organizationId, campaignId) => transaction.campaign.findFirst({
            where: { id: campaignId, organizationId },
            select: { id: true, status: true, createdById: true },
        }),
        findRetryableRecipients: (organizationId, campaignId, maxAttempts, recipientId) => transaction.campaignRecipient.findMany({
            where: {
                campaignId,
                campaign: { organizationId },
                ...(recipientId ? { id: recipientId } : {}),
                status: "FAILED",
                lastErrorCode: { in: ["TRANSIENT", "RATE_LIMIT"] },
                attemptCount: { lt: maxAttempts },
                contact: {
                    organizationId,
                    status: "ACTIVE",
                    marketingConsentAt: { not: null },
                    suppressions: { none: { organizationId } },
                },
            },
            orderBy: { id: "asc" },
            select: { id: true, attemptCount: true },
        }),
        claimRecipient: async (organizationId, campaignId, recipient, maxAttempts) => {
            const changed = await transaction.campaignRecipient.updateMany({
                where: {
                    id: recipient.id,
                    campaignId,
                    campaign: { organizationId },
                    status: "FAILED",
                    lastErrorCode: { in: ["TRANSIENT", "RATE_LIMIT"] },
                    attemptCount: { equals: recipient.attemptCount, lt: maxAttempts },
                    contact: {
                        organizationId,
                        status: "ACTIVE",
                        marketingConsentAt: { not: null },
                        suppressions: { none: { organizationId } },
                    },
                },
                data: { status: "QUEUED", lastErrorCode: null, startedAt: null },
            });
            return changed.count === 1;
        },
        resetOutbox: async (organizationId, campaignId, recipientId, nextAttempt) => {
            const updated = await transaction.campaignOutbox.updateMany({
                where: { recipientId, campaignId, campaign: { organizationId } },
                data: {
                    idempotencyKey: `recipient-${recipientId}-retry-${nextAttempt}`,
                    status: "PENDING",
                    availableAt: new Date(),
                    publishedAt: null,
                    attempts: 0,
                    lastErrorCode: null,
                },
            });
            if (updated.count !== 1) throw appError(status.NOT_FOUND, "Campaign recipient outbox record not found.");
        },
        resumeCampaign: async (organizationId, campaignId) => {
            const result = await transaction.campaign.updateMany({
                where: { id: campaignId, organizationId, status: { not: "CANCELED" } },
                data: { status: "RUNNING", completedAt: null },
            });
            return result.count === 1;
        },
        });
    }),
});

export const CampaignDetailsService = {
    listRecipients: listCampaignRecipients,
    getSummary: getCampaignSummary,
    retryFailed: retryFailedCampaign,
    retryRecipient: (organizationId: string, campaignId: string, recipientId: string) =>
        retryFailedCampaign(organizationId, campaignId, recipientId),
};
