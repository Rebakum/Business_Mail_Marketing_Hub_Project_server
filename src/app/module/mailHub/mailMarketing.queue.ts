import { DelayedError, Queue, UnrecoverableError, Worker, type Job } from "bullmq";
import { randomUUID } from "node:crypto";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { envVars } from "@/app/config/env";
import { prisma } from "@/app/lib/prisma";
import { MailboxEmailService } from "./mailbox.email.service";
import {
    assertCampaignWorkerAllowed,
    campaignSendDisposition,
    isCampaignWorkerJobAllowed,
    validateCampaignPublicOrigin,
} from "./campaignWorkerPolicy";
import {
    CAMPAIGN_MAILBOX_AUTH_BREAKER_THRESHOLD,
    CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS,
    CAMPAIGN_RETRY_DELAYS_MS,
    delayCampaignJobUntil,
    getCampaignThrottleUntil,
    MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
} from "./mailMarketing.limits";
import { campaignRetryDelayMs, classifyMailDeliveryError } from "./mailDeliveryError";
import { recordCampaignDeliveryEvent } from "./campaignDeliveryEvents.service";
import {
    createUnsubscribeToken,
    decryptUnsubscribeToken,
    renderCampaignEmail,
} from "./mailMarketing.service";
import { processCampaignOutbox } from "./campaignWorkerProcessing";
import { CampaignDsnIngestionService } from "./campaignDsnIngestion.service";
import { createWorkspaceNotification } from "./notification.service";
import { resolveCampaignSendLimits } from "./mailHubSendLimits";
import {
    evaluateRecipientEligibility,
    isValidCampaignEmail,
} from "./campaignSnapshot";
import {
    createCampaignEmailProvider,
    type CampaignEmailProvider,
} from "./campaignEmailProvider";
import { prepareCampaignEmailTrackingInTransactionSafely } from "./campaignTracking.service";
import {
    CAMPAIGN_QUEUE_NAME,
    campaignQueueRedisHost,
    createCampaignQueueConnection,
    markRedisReady,
    reportRedisUnavailable,
} from "./campaignQueue";
import {
    campaignQueueJobId,
    recoverMissingCampaignJobs,
    type CampaignDispatchRecoveryCampaign,
    type CampaignDispatchRecoveryOutbox,
} from "./campaignQueueRecovery";

const QUEUE_NAME = CAMPAIGN_QUEUE_NAME;
const OUTBOX_BATCH_SIZE = 50;
const CONTACT_BATCH_SIZE = 500;
const ACTIVE_RECIPIENT_STATUSES = ["PENDING", "QUEUED", "PROCESSING", "RETRYING"] as const;

interface CampaignJob {
    outboxId: string;
    organizationId: string;
}

interface CampaignWorkerScope {
    organizationId: string;
    campaignIds: ReadonlySet<string>;
    recipientIds: ReadonlySet<string>;
    recipientEmails: ReadonlySet<string>;
    dailySendLimit: number;
    ratePerMinute: number;
}

export interface IsolatedCampaignRunOptions {
    organizationId: string;
    campaignIds: readonly string[];
    allowedRecipientEmails: readonly string[];
}

export interface IsolatedCampaignRunSummary {
    queueName: string;
    campaignIds: string[];
    recipientCount: number;
    beforeCounts: Record<string, number>;
    afterCounts: Record<string, number>;
}

const SUBMITTED_RECIPIENT_STATUSES = new Set(["SENT", "OPENED", "CLICKED", "REPLIED"]);

function safeErrorType(error: unknown): string {
    if (error instanceof AppError) return "AppError";
    if (!(error instanceof Error)) return "UnknownError";
    const type = error.constructor.name;
    return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(type) ? type : "Error";
}

type CampaignSmtpEventOutcome = "accepted" | "rejected" | "failed";

export function campaignSmtpEventDedupeKey(
    campaignId: string,
    recipientId: string,
    attempt: number,
    outcome: CampaignSmtpEventOutcome,
): string {
    return `campaign:${campaignId}:recipient:${recipientId}:attempt:${attempt}:${outcome}`;
}

function publicOrigin(environmentName: string, label: string): string {
    const configured = environmentName === "MAILHUB_PUBLIC_URL"
        ? envVars.MAILHUB_PUBLIC_URL
        : envVars.MAILHUB_PUBLIC_API_URL;
    return validateCampaignPublicOrigin(configured, label, envVars);
}

function unsubscribePageUrl(token: string): string {
    const origin = publicOrigin("MAILHUB_PUBLIC_URL", "Campaign unsubscribe page URL");
    const url = new URL("/unsubscribe", origin);
    url.searchParams.set("token", token);
    return url.toString();
}

function unsubscribeApiUrl(token: string): string {
    const origin = publicOrigin("MAILHUB_PUBLIC_API_URL", "Campaign unsubscribe API URL");
    const url = new URL("/api/v1/mail-hub/unsubscribe", origin);
    url.searchParams.set("token", token);
    return url.toString();
}

async function publishOutbox(queue: Queue<CampaignJob>): Promise<void> {
    const now = new Date();
    await prisma.campaignOutbox.updateMany({
        where: {
            status: "PROCESSING",
            updatedAt: { lt: new Date(now.getTime() - 60_000) },
        },
        data: { status: "PENDING" },
    });
    const entries = await prisma.campaignOutbox.findMany({
        where: { status: "PENDING", availableAt: { lte: now } },
        orderBy: [{ availableAt: "asc" }, { id: "asc" }],
        take: OUTBOX_BATCH_SIZE,
        select: {
            id: true,
            type: true,
            recipientId: true,
            idempotencyKey: true,
            campaign: { select: { organizationId: true } },
        },
    });
    for (const entry of entries) {
        const claimed = await prisma.campaignOutbox.updateMany({
            where: {
                id: entry.id,
                status: "PENDING",
                campaign: { organizationId: entry.campaign.organizationId },
            },
            data: { status: "PROCESSING", attempts: { increment: 1 } },
        });
        if (claimed.count !== 1) continue;
        try {
            await queue.add(entry.type, {
                outboxId: entry.id,
                organizationId: entry.campaign.organizationId,
            }, {
                jobId: campaignQueueJobId({
                    id: entry.id,
                    type: entry.type,
                    recipientId: entry.recipientId,
                    idempotencyKey: entry.idempotencyKey,
                }),
                attempts: MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
                backoff: {
                    type: "fixed",
                    delay: envVars.MAILHUB_CAMPAIGN_RETRY_DELAYS_MS?.[0] ?? CAMPAIGN_RETRY_DELAYS_MS[0],
                },
                removeOnComplete: { age: 7 * 24 * 60 * 60 },
                removeOnFail: { age: 30 * 24 * 60 * 60 },
            });
            await prisma.campaignOutbox.updateMany({
                where: { id: entry.id, campaign: { organizationId: entry.campaign.organizationId } },
                data: { status: "PUBLISHED", publishedAt: new Date(), lastErrorCode: null },
            });
        } catch (error) {
            console.error("Campaign outbox publish failed.", {
                outboxId: entry.id,
                jobType: entry.type,
                category: safeErrorType(error),
            });
            await prisma.campaignOutbox.updateMany({
                where: { id: entry.id, campaign: { organizationId: entry.campaign.organizationId } },
                data: {
                    status: "PENDING",
                    availableAt: new Date(Date.now() + 30_000),
                    lastErrorCode: "QUEUE_PUBLISH_FAILED",
                },
            });
        }
    }
}

async function recoverMissingCampaignQueueJobs(queue: Queue<CampaignJob>): Promise<number> {
    const now = new Date();
    return recoverMissingCampaignJobs({
        findDueCampaigns: (currentTime) => prisma.campaign.findMany({
            where: {
                status: { in: ["QUEUED", "SCHEDULED", "RUNNING"] },
                OR: [
                    { status: "RUNNING" },
                    { scheduledAt: null },
                    { scheduledAt: { lte: currentTime } },
                ],
            },
            select: { id: true, organizationId: true, status: true, scheduledAt: true },
        }),
        findOutboxes: async (campaignId, currentTime) => {
            const staleProcessingBefore = new Date(currentTime.getTime() - 5 * 60_000);
            const outboxes = await prisma.campaignOutbox.findMany({
                where: {
                    campaignId,
                    status: { in: ["PENDING", "PUBLISHED", "PROCESSING"] },
                    OR: [
                        { type: "DISPATCH_CAMPAIGN" },
                        {
                            type: "SEND_RECIPIENT",
                            recipient: {
                                is: { status: { in: ["PENDING", "QUEUED", "RETRYING"] } },
                            },
                        },
                        {
                            type: "SEND_RECIPIENT",
                            recipient: {
                                is: {
                                    status: "PROCESSING",
                                    startedAt: { lt: staleProcessingBefore },
                                },
                            },
                        },
                    ],
                },
                select: {
                    id: true,
                    type: true,
                    status: true,
                    recipientId: true,
                    idempotencyKey: true,
                    recipient: { select: { status: true, startedAt: true, attemptCount: true } },
                },
            });
            return outboxes.map((outbox) => ({
                id: outbox.id,
                type: outbox.type,
                status: outbox.status,
                recipientId: outbox.recipientId,
                idempotencyKey: outbox.idempotencyKey,
                recipientAttemptCount: outbox.recipient?.attemptCount,
                recipientStatus: outbox.recipient?.status ?? null,
                recipientStartedAt: outbox.recipient?.startedAt ?? null,
            }));
        },
        createDispatchOutbox: async (campaign: CampaignDispatchRecoveryCampaign, availableAt) => {
            const outbox = await prisma.campaignOutbox.upsert({
                where: { idempotencyKey: `campaign:${campaign.id}` },
                create: {
                    campaignId: campaign.id,
                    type: "DISPATCH_CAMPAIGN",
                    idempotencyKey: `campaign:${campaign.id}`,
                    availableAt,
                },
                update: {},
                select: { id: true, type: true, status: true, recipientId: true },
            });
            return {
                id: outbox.id,
                type: outbox.type,
                status: outbox.status,
                recipientId: outbox.recipientId,
                recipientStatus: null,
                recipientStartedAt: null,
            } satisfies CampaignDispatchRecoveryOutbox;
        },
        requeueOutbox: async (outboxId, availableAt) => {
            const updated = await prisma.campaignOutbox.updateMany({
                where: { id: outboxId, status: { in: ["PENDING", "PUBLISHED"] } },
                data: {
                    status: "PENDING",
                    availableAt,
                    publishedAt: null,
                    lastErrorCode: null,
                },
            });
            return updated.count === 1;
        },
    }, queue, now);
}

async function finishCampaignIfIdle(campaignId: string, organizationId: string): Promise<void> {
    const activeCount = await prisma.campaignRecipient.count({
        where: {
            campaignId,
            campaign: { organizationId },
            status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
        },
    });
    if (activeCount > 0) return;
    const [campaign, recipientCount, failedCount] = await prisma.$transaction([
        prisma.campaign.findFirst({
            where: { id: campaignId, organizationId },
            select: { createdById: true },
        }),
        prisma.campaignRecipient.count({ where: { campaignId, campaign: { organizationId } } }),
        prisma.campaignRecipient.count({
            where: { campaignId, campaign: { organizationId }, status: { in: ["FAILED", "BOUNCED"] } },
        }),
    ]);
    if (!campaign) return;
    const finalStatus = recipientCount > 0 && failedCount === recipientCount
        ? "FAILED"
        : "COMPLETED";
    const completedAt = new Date();
    const completed = await prisma.campaign.updateMany({
        where: { id: campaignId, organizationId, status: "RUNNING" },
        data: {
            status: finalStatus,
            completedAt,
        },
    });
    if (completed.count !== 1) return;
    const notificationType = finalStatus === "FAILED"
        ? "CAMPAIGN_FAILED"
        : failedCount > 0
            ? "CAMPAIGN_PARTIALLY_COMPLETED"
            : "CAMPAIGN_COMPLETED";
    await createWorkspaceNotification({
        userId: campaign.createdById,
        organizationId,
        type: notificationType,
        dedupeKey: `campaign.finished.${campaignId}`,
        resourceType: "campaign",
        resourceId: campaignId,
        body: `${recipientCount - failedCount} deliveries completed; ${failedCount} failed.`,
    });
}

async function dispatchCampaign(
    campaignId: string,
    organizationId: string,
    scope?: CampaignWorkerScope,
): Promise<void> {
    if (scope && !isCampaignWorkerJobAllowed(scope, organizationId, campaignId, null)) {
        throw new Error("Campaign is outside the isolated worker scope.");
    }
    const campaign = await prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        select: {
            id: true,
            organizationId: true,
            createdById: true,
            status: true,
            scheduledAt: true,
        },
    });
    if (!campaign || !["QUEUED", "SCHEDULED", "RUNNING"].includes(campaign.status)) return;
    if (campaign.scheduledAt && campaign.scheduledAt.getTime() > Date.now()) return;

    const startedAt = new Date();
    const started = await prisma.campaign.updateMany({
        where: { id: campaignId, organizationId, status: { in: ["QUEUED", "SCHEDULED"] } },
        data: { status: "RUNNING", startedAt },
    });
    if (started.count === 1) {
        await createWorkspaceNotification({
            userId: campaign.createdById,
            organizationId,
            type: "CAMPAIGN_STARTED",
            dedupeKey: `campaign.started.${campaignId}`,
            resourceType: "campaign",
            resourceId: campaignId,
        });
    }
    const runningCampaign = await prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        select: { status: true },
    });
    if (runningCampaign?.status !== "RUNNING") return;
    let recipientCursor: string | undefined;
    while (true) {
        const currentCampaign = await prisma.campaign.findFirst({
            where: { id: campaignId, organizationId },
            select: { status: true },
        });
        if (currentCampaign?.status !== "RUNNING") return;
        const recipients = await prisma.campaignRecipient.findMany({
            where: {
                campaignId,
                campaign: { organizationId },
                status: "QUEUED",
                ...(scope ? { id: { in: [...scope.recipientIds] } } : {}),
            },
            orderBy: { id: "asc" },
            take: CONTACT_BATCH_SIZE,
            ...(recipientCursor ? { cursor: { id: recipientCursor }, skip: 1 } : {}),
            select: { id: true },
        });
        if (recipients.length === 0) break;
        if (recipients.length) {
            await prisma.campaignOutbox.createMany({
                data: recipients.map((recipient) => ({
                    campaignId,
                    recipientId: recipient.id,
                    idempotencyKey: `recipient-${recipient.id}`,
                    type: "SEND_RECIPIENT",
                    availableAt: new Date(),
                })),
                skipDuplicates: true,
            });
        }
        recipientCursor = recipients[recipients.length - 1].id;
        if (recipients.length < CONTACT_BATCH_SIZE) break;
    }
    await finishCampaignIfIdle(campaignId, organizationId);
}

async function getOrCreateUnsubscribeToken(
    context: { organizationId: string; contactId: string; campaignRecipientId: string },
): Promise<string> {
    const tokenScope = {
        campaignRecipientId: context.campaignRecipientId,
        organizationId: context.organizationId,
        contactId: context.contactId,
        campaignRecipient: { campaign: { organizationId: context.organizationId } },
    };
    const existing = await prisma.unsubscribeToken.findFirst({
        where: tokenScope,
        select: { tokenCiphertext: true, tokenNonce: true, tokenAuthTag: true },
    });
    if (existing) return decryptUnsubscribeToken(existing, context);

    const envelope = createUnsubscribeToken(context);
    try {
        await prisma.unsubscribeToken.create({
            data: {
                ...context,
                tokenHash: envelope.tokenHash,
                tokenCiphertext: envelope.tokenCiphertext,
                tokenNonce: envelope.tokenNonce,
                tokenAuthTag: envelope.tokenAuthTag,
                expiresAt: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000),
            },
        });
        return envelope.token;
    } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
            const raced = await prisma.unsubscribeToken.findFirst({
                where: tokenScope,
                select: { tokenCiphertext: true, tokenNonce: true, tokenAuthTag: true },
            });
            if (raced) return decryptUnsubscribeToken(raced, context);
        }
        throw new AppError(status.INTERNAL_SERVER_ERROR, "Unsubscribe token could not be stored.");
    }
}

async function sendRecipient(
    recipientId: string,
    job: Job<CampaignJob>,
    emailProvider: CampaignEmailProvider,
    scope?: CampaignWorkerScope,
): Promise<void> {
    if (scope && !scope.recipientIds.has(recipientId)) {
        throw new Error("Recipient is outside the isolated worker scope.");
    }
    const recipient = await prisma.campaignRecipient.findFirst({
        where: {
            id: recipientId,
            campaign: { organizationId: job.data.organizationId },
        },
        include: { campaign: { include: { emailTemplate: true } }, contact: true },
    });
    if (!recipient) return;
    if (SUBMITTED_RECIPIENT_STATUSES.has(recipient.status) ||
        ["FAILED", "BOUNCED", "UNSUBSCRIBED", "CANCELED"].includes(recipient.status)) return;
    const campaign = recipient.campaign;
    if (campaign.organizationId !== job.data.organizationId) return;
    if (scope && !isCampaignWorkerJobAllowed(scope, campaign.organizationId, campaign.id, recipientId)) {
        throw new Error("Campaign is outside the isolated worker scope.");
    }
    const contact = recipient.contact;
    if (scope && !scope.recipientEmails.has(contact.email.trim().toLowerCase())) {
        throw new Error("Recipient email is outside the isolated worker scope.");
    }
    const sendDisposition = campaignSendDisposition(campaign.status);
    if (sendDisposition === "wait") {
        await delayCampaignJobUntil(job, new Date(Date.now() + 30_000));
    }
    if (campaign.status === "CANCELED") {
        await prisma.campaignRecipient.updateMany({
            where: {
                id: recipientId,
                campaign: { organizationId: job.data.organizationId },
                status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
            },
            data: { status: "CANCELED", lastErrorCode: "CAMPAIGN_CANCELED" },
        });
        await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        return;
    }
    if (sendDisposition !== "send") return;
    const staleProcessingBefore = new Date(Date.now() - 5 * 60_000);
    if (
        recipient.status === "PROCESSING" &&
        recipient.startedAt &&
        recipient.startedAt > staleProcessingBefore
    ) {
        await delayCampaignJobUntil(job, new Date(Date.now() + 30_000));
    }
    if (recipient.attemptCount >= MAX_CAMPAIGN_RECIPIENT_ATTEMPTS) {
        await prisma.campaignRecipient.updateMany({
            where: {
                id: recipientId,
                campaign: { organizationId: job.data.organizationId },
                status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
                attemptCount: { gte: MAX_CAMPAIGN_RECIPIENT_ATTEMPTS },
            },
            data: { status: "FAILED", lastErrorCode: "ATTEMPT_LIMIT_REACHED" },
        });
        await finishCampaignIfIdle(recipient.campaignId, campaign.organizationId);
        return;
    }
    if (
        !campaign.mailboxId ||
        !campaign.emailTemplate ||
        contact.status !== "ACTIVE" ||
        !contact.marketingConsentAt
    ) {
        await prisma.campaignRecipient.updateMany({
            where: { id: recipientId, campaign: { organizationId: job.data.organizationId } },
            data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
        });
        await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        return;
    }
    if (!isValidCampaignEmail(contact.email)) {
        await prisma.campaignRecipient.updateMany({
            where: { id: recipientId, campaign: { organizationId: job.data.organizationId } },
            data: { status: "UNSUBSCRIBED", lastErrorCode: "INVALID_EMAIL" },
        });
        await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        return;
    }
    const suppression = await prisma.suppression.findUnique({
        where: { organizationId_email: { organizationId: campaign.organizationId, email: contact.email } },
        select: { id: true },
    });
    if (suppression) {
        await prisma.campaignRecipient.updateMany({
            where: { id: recipientId, campaign: { organizationId: job.data.organizationId } },
            data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
        });
        await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        return;
    }

    const attempt = recipient.attemptCount + 1;
    let smtpSubmissionFailed = false;
    try {
        const currentContact = await prisma.contact.findFirst({
            where: {
                id: contact.id,
                organizationId: campaign.organizationId,
                status: "ACTIVE",
                marketingConsentAt: { not: null },
            },
            select: {
                id: true,
                email: true,
                name: true,
                firstName: true,
                lastName: true,
                company: true,
            },
        });
        if (!currentContact) {
            await prisma.campaignRecipient.updateMany({
                where: { id: recipientId, campaign: { organizationId: job.data.organizationId } },
                data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
            });
            await finishCampaignIfIdle(campaign.id, campaign.organizationId);
            return;
        }
        if (!isValidCampaignEmail(currentContact.email)) {
            await prisma.campaignRecipient.updateMany({
                where: { id: recipientId, campaign: { organizationId: job.data.organizationId } },
                data: { status: "UNSUBSCRIBED", lastErrorCode: "INVALID_EMAIL" },
            });
            await finishCampaignIfIdle(campaign.id, campaign.organizationId);
            return;
        }
        const currentSuppression = await prisma.suppression.findUnique({
            where: {
                organizationId_email: {
                    organizationId: campaign.organizationId,
                    email: currentContact.email,
                },
            },
            select: { id: true },
        });
        if (currentSuppression) {
            await prisma.campaignRecipient.updateMany({
                where: { id: recipientId, campaign: { organizationId: job.data.organizationId } },
                data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
            });
            await finishCampaignIfIdle(campaign.id, campaign.organizationId);
            return;
        }
        const unsubscribeToken = await getOrCreateUnsubscribeToken({
            organizationId: campaign.organizationId,
            contactId: currentContact.id,
            campaignRecipientId: recipientId,
        });
        const unsubscribeUrl = unsubscribePageUrl(unsubscribeToken);
        const oneClickUnsubscribeUrl = unsubscribeApiUrl(unsubscribeToken);
        const submission = await prisma.$transaction(async (transaction) => {
            await transaction.$queryRaw<Array<{ locked: boolean }>>`
                SELECT pg_advisory_xact_lock(hashtextextended(${campaign.organizationId}, 0)) IS NULL AS "locked"
            `;
            const campaignState = await transaction.$queryRaw<Array<{ status: string }>>`
                SELECT "status" FROM "campaign"
                WHERE "id" = ${campaign.id} AND "organizationId" = ${job.data.organizationId}
                FOR UPDATE
            `;
            if (campaignSendDisposition(campaignState[0]?.status ?? "") !== "send") {
                if (campaignState[0]?.status === "CANCELED") {
                    await transaction.campaignRecipient.updateMany({
                        where: {
                            id: recipientId,
                            campaign: { organizationId: job.data.organizationId },
                            status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
                        },
                        data: { status: "CANCELED", lastErrorCode: "CAMPAIGN_CANCELED" },
                    });
                    return { state: "canceled" as const };
                }
                return { state: "paused" as const };
            }
            const deliveryContacts = await transaction.$queryRaw<Array<{
                id: string;
                email: string;
                source: string | null;
                name: string | null;
                firstName: string | null;
                lastName: string | null;
                company: string | null;
                status: string;
                marketingConsentAt: Date | null;
                emailVerifiedAt: Date | null;
            }>>`
                SELECT "id", "email", "source", "name", "firstName", "lastName", "company", "status", "marketingConsentAt", "emailVerifiedAt"
                FROM "contact"
                WHERE "id" = ${contact.id} AND "organizationId" = ${campaign.organizationId}
                FOR UPDATE
            `;
            const deliveryContact = deliveryContacts[0];
            if (
                !deliveryContact ||
                deliveryContact.status !== "ACTIVE" ||
                !deliveryContact.marketingConsentAt
            ) {
                await transaction.campaignRecipient.updateMany({
                    where: {
                        id: recipientId,
                        campaign: { organizationId: job.data.organizationId },
                        status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
                    },
                    data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
                });
                return { state: "skipped" as const };
            }
            if (scope && !scope.recipientEmails.has(deliveryContact.email.trim().toLowerCase())) {
                return { state: "blocked" as const };
            }
            if (!isValidCampaignEmail(deliveryContact.email)) {
                await transaction.campaignRecipient.updateMany({
                    where: {
                        id: recipientId,
                        campaign: { organizationId: job.data.organizationId },
                        status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
                    },
                    data: { status: "UNSUBSCRIBED", lastErrorCode: "INVALID_EMAIL" },
                });
                return { state: "skipped" as const };
            }
            const deliverySuppression = await transaction.suppression.findUnique({
                where: {
                    organizationId_email: {
                        organizationId: campaign.organizationId,
                        email: deliveryContact.email,
                    },
                },
                select: { id: true },
            });
            if (deliverySuppression) {
                await transaction.campaignRecipient.updateMany({
                    where: {
                        id: recipientId,
                        campaign: { organizationId: job.data.organizationId },
                        status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
                    },
                    data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
                });
                return { state: "skipped" as const };
            }
            const verificationSettings = await transaction.mailHubSettings.findUnique({
                where: { organizationId: campaign.organizationId },
                select: { verificationMode: true },
            });
            const eligibility = evaluateRecipientEligibility({
                id: deliveryContact.id,
                email: deliveryContact.email,
                source: deliveryContact.source,
                status: deliveryContact.status,
                marketingConsentAt: deliveryContact.marketingConsentAt,
                emailVerifiedAt: deliveryContact.emailVerifiedAt,
                suppressed: false,
            }, verificationSettings?.verificationMode ?? "WARN");
            if (!eligibility.eligible && eligibility.reason === "EMAIL_NOT_VERIFIED") {
                await transaction.campaignRecipient.updateMany({
                    where: {
                        id: recipientId,
                        campaign: { organizationId: job.data.organizationId },
                        status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
                    },
                    data: {
                        status: "FAILED",
                        lastErrorCode: "CONTACT_EMAIL_UNVERIFIED",
                    },
                });
                return { state: "failed" as const };
            }
            const claimed = await transaction.campaignRecipient.updateMany({
                where: {
                    id: recipientId,
                    campaign: { organizationId: job.data.organizationId },
                    attemptCount: {
                        equals: recipient.attemptCount,
                        lt: MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
                    },
                    OR: [
                        { status: { in: ["PENDING", "QUEUED", "RETRYING"] } },
                        { status: "PROCESSING", startedAt: { lt: staleProcessingBefore } },
                    ],
                },
                data: {
                    status: "PROCESSING",
                    attemptCount: { increment: 1 },
                    startedAt: new Date(),
                },
            });
            if (claimed.count !== 1) return { state: "skipped" as const };

            const now = new Date();
            const utcDayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
            const utcNextDayStart = new Date(utcDayStart.getTime() + 24 * 60 * 60 * 1000);
            const recentWindowStart = new Date(now.getTime() - 60_000);
            const settings = await transaction.mailHubSettings.findUnique({
                where: { organizationId: campaign.organizationId },
                select: { dailySendLimit: true, ratePerMinute: true },
            });
            const customerMembership = await transaction.membership.findFirst({
                where: {
                    organizationId: campaign.organizationId,
                    removedAt: null,
                    user: { accountType: "CUSTOMER" },
                },
                select: { id: true },
            });
            const sendLimits = resolveCampaignSendLimits(
                settings,
                customerMembership !== null,
                {
                    customerDailySendLimit: envVars.MAILHUB_DEFAULT_DAILY_SEND_LIMIT,
                    customerRatePerMinute: envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
                    staffRatePerMinute: envVars.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? 60,
                },
            );
            const boundedSendLimits = scope
                ? {
                    dailySendLimit: sendLimits.dailySendLimit === null
                        ? scope.dailySendLimit
                        : Math.min(sendLimits.dailySendLimit, scope.dailySendLimit),
                    ratePerMinute: sendLimits.ratePerMinute === null
                        ? scope.ratePerMinute
                        : Math.min(sendLimits.ratePerMinute, scope.ratePerMinute),
                }
                : sendLimits;
            const dailySubmitted = await transaction.campaignRecipient.count({
                where: {
                    id: { not: recipientId },
                    campaign: { organizationId: campaign.organizationId },
                    OR: [
                        {
                            status: { in: ["SENT", "OPENED", "CLICKED", "REPLIED"] },
                            sentAt: { gte: utcDayStart, lt: utcNextDayStart },
                        },
                        {
                            status: "PROCESSING",
                            startedAt: { gte: utcDayStart, lt: utcNextDayStart },
                        },
                    ],
                },
            });
            const recentSubmissions = await transaction.$queryRaw<Array<{
                count: number;
                oldest: Date | null;
            }>>`
                SELECT
                    COUNT(*)::int AS "count",
                    MIN(CASE
                        WHEN r."status" IN ('SENT', 'OPENED', 'CLICKED', 'REPLIED') THEN r."sentAt"
                        ELSE r."startedAt"
                    END) AS "oldest"
                FROM "campaign_recipient" r
                INNER JOIN "campaign" c ON c."id" = r."campaignId"
                WHERE c."organizationId" = ${campaign.organizationId}
                  AND r."id" <> ${recipientId}
                  AND (
                    (r."status" IN ('SENT', 'OPENED', 'CLICKED', 'REPLIED') AND r."sentAt" >= ${recentWindowStart})
                    OR (r."status" = 'PROCESSING' AND r."startedAt" >= ${recentWindowStart})
                  )
            `;
            const throttleUntil = getCampaignThrottleUntil(now, {
                dailySendLimit: boundedSendLimits.dailySendLimit,
                submittedToday: dailySubmitted,
                ratePerMinute: boundedSendLimits.ratePerMinute ?? envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
                submittedInLastMinute: recentSubmissions[0]?.count ?? 0,
                oldestRecentSubmission: recentSubmissions[0]?.oldest ?? null,
            });
            if (throttleUntil) {
                await transaction.campaignRecipient.updateMany({
                    where: {
                        id: recipientId,
                        campaign: { organizationId: job.data.organizationId },
                    },
                    data: {
                        status: "QUEUED",
                        attemptCount: { decrement: 1 },
                        startedAt: null,
                    },
                });
                const dailyLimitDelayed = sendLimits.dailySendLimit != null &&
                    dailySubmitted >= sendLimits.dailySendLimit;
                return { state: "deferred" as const, until: throttleUntil, dailyLimitDelayed };
            }

            const deliveryVariables = {
                email: deliveryContact.email,
                firstName: deliveryContact.firstName ?? deliveryContact.name?.trim().split(/\s+/)[0] ?? "",
                lastName: deliveryContact.lastName ?? deliveryContact.name?.trim().split(/\s+/).slice(1).join(" ") ?? "",
                company: deliveryContact.company ?? "",
            };
            const rendered = renderCampaignEmail(
                campaign.emailTemplate!,
                campaign.subjectLine,
                deliveryVariables,
                unsubscribeUrl,
            );
            const trackedEmail = await prepareCampaignEmailTrackingInTransactionSafely(
                transaction,
                {
                    organizationId: campaign.organizationId,
                    campaignId: campaign.id,
                    campaignName: campaign.name,
                    recipientId,
                    html: rendered.html,
                    unsubscribeUrls: [unsubscribeUrl, oneClickUnsubscribeUrl],
                    trackingOrigin: publicOrigin(
                        "MAILHUB_PUBLIC_API_URL",
                        "Campaign tracking URL",
                    ),
                },
            );
            const result = await emailProvider.send(campaign.organizationId, campaign.mailboxId!, {
                mode: "new",
                to: [deliveryContact.email],
                cc: [],
                bcc: [],
                subject: rendered.subject,
                html: trackedEmail.html,
                text: rendered.text,
                attachments: [],
                marketingUnsubscribeUrl: oneClickUnsubscribeUrl,
            }, { saveToSent: false }).catch((error: unknown) => {
                smtpSubmissionFailed = true;
                throw error;
            });
            if (result.rejectedRecipients.length > 0 || !result.acceptedRecipients.length) {
                const rejected = Object.assign(new Error("SMTP recipient rejected."), {
                    responseCode: "550",
                    response: "550 Recipient address rejected.",
                });
                const classified = classifyMailDeliveryError(rejected);
                const failedAt = new Date();
                await transaction.campaignRecipient.updateMany({
                    where: {
                        id: recipientId,
                        campaign: { organizationId: job.data.organizationId },
                    },
                    data: {
                        status: "FAILED",
                        lastErrorCode: classified.errorCode,
                    },
                });
                await transaction.campaignDeliveryAttempt.create({
                    data: {
                        campaignId: campaign.id,
                        recipientId,
                        attemptNumber: attempt,
                        status: "FAILED",
                        errorCode: classified.errorCode,
                        providerResponseCode: classified.providerResponseCode,
                        providerMessage: classified.providerMessage,
                    },
                });
                const dedupeKey = campaignSmtpEventDedupeKey(
                    campaign.id,
                    recipientId,
                    attempt,
                    "rejected",
                );
                const eventResult = await recordCampaignDeliveryEvent(transaction, {
                    organizationId: campaign.organizationId,
                    sourceKey: "campaign-smtp",
                    campaignId: campaign.id,
                    recipientId,
                }, {
                    source: "SMTP",
                    type: "FAILED",
                    sourceVerified: true,
                    dedupeKey,
                    messageId: result.messageId,
                    providerMessageId: result.messageId,
                    smtpCode: classified.providerResponseCode,
                    retryable: false,
                    occurredAt: failedAt,
                }, failedAt);
                if (!eventResult.recorded) {
                    console.warn("Campaign SMTP delivery event was not recorded.", {
                        recipientId,
                        dedupeKeyPrefix: dedupeKey.slice(0, 64),
                    });
                }
                return { state: "failed" as const };
            }
            const submittedAt = new Date();
            await transaction.campaignRecipient.updateMany({
                where: {
                    id: recipientId,
                    campaign: { organizationId: job.data.organizationId },
                },
                data: {
                    status: "SENT",
                    sentAt: submittedAt,
                    providerMessageId: result.messageId,
                    lastErrorCode: null,
                },
            });
            await transaction.campaignDeliveryAttempt.create({
                data: {
                    campaignId: campaign.id,
                    recipientId,
                    attemptNumber: attempt,
                    status: "SENT",
                    providerMessage: result.messageId?.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200) ?? null,
                },
            });
            const dedupeKey = campaignSmtpEventDedupeKey(
                campaign.id,
                recipientId,
                attempt,
                "accepted",
            );
            const eventResult = await recordCampaignDeliveryEvent(transaction, {
                organizationId: campaign.organizationId,
                sourceKey: "campaign-smtp",
                campaignId: campaign.id,
                recipientId,
            }, {
                source: "SMTP",
                type: "SMTP_ACCEPTED",
                sourceVerified: true,
                dedupeKey,
                messageId: result.messageId,
                providerMessageId: result.messageId,
                occurredAt: submittedAt,
            }, submittedAt);
            if (!eventResult.recorded) {
                console.warn("Campaign SMTP delivery event was not recorded.", {
                    recipientId,
                    dedupeKeyPrefix: dedupeKey.slice(0, 64),
                });
            }
            return { state: "sent" as const };
        }, { maxWait: 10_000, timeout: 180_000 });
        if (submission.state === "deferred") {
            await prisma.campaignOutbox.updateMany({
                where: {
                    id: job.data.outboxId,
                    status: "PUBLISHED",
                    campaign: { organizationId: job.data.organizationId },
                },
                data: {
                    availableAt: submission.until,
                    lastErrorCode: submission.dailyLimitDelayed ? "DAILY_LIMIT_DELAY" : "RATE_LIMIT_DELAY",
                },
            });
            await delayCampaignJobUntil(job, submission.until);
        }
        if (submission.state === "blocked") {
            return;
        }
        if (submission.state === "paused") {
            await delayCampaignJobUntil(job, new Date(Date.now() + 30_000));
        }
        if (submission.state === "canceled") await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        if (submission.state === "sent" || submission.state === "failed" || submission.state === "skipped") {
            await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        }
    } catch (error) {
        if (error instanceof DelayedError) throw error;
        const classified = classifyMailDeliveryError(
            error instanceof AppError && error.statusCode === status.SERVICE_UNAVAILABLE
                ? Object.assign(new Error("Mail server configuration unavailable."), {
                    code: "CONFIG",
                    responseCode: null,
                })
                : error,
        );
        const retryDelay = campaignRetryDelayMs(
            classified.errorCode,
            attempt,
            MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
            envVars.MAILHUB_CAMPAIGN_RETRY_DELAYS_MS ?? CAMPAIGN_RETRY_DELAYS_MS,
            envVars.MAILHUB_CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS ?? CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS,
        );
        const failed = retryDelay === null;
        const errorCode = classified.errorCode;
        const failedAt = new Date();
        await prisma.$transaction(async (transaction) => {
            await transaction.campaignRecipient.updateMany({
                where: {
                    id: recipientId,
                    campaignId: campaign.id,
                    campaign: { organizationId: job.data.organizationId },
                    status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
                },
                data: {
                    status: failed ? "FAILED" : "RETRYING",
                    lastErrorCode: errorCode,
                    attemptCount: { increment: 1 },
                },
            });
            await transaction.campaignDeliveryAttempt.create({
                data: {
                    campaignId: campaign.id,
                    recipientId,
                    attemptNumber: attempt,
                    status: failed ? "FAILED" : "RETRYING",
                    errorCode,
                    providerResponseCode: classified.providerResponseCode,
                    providerMessage: classified.providerMessage,
                },
            });
            if (smtpSubmissionFailed) {
                const dedupeKey = campaignSmtpEventDedupeKey(
                    campaign.id,
                    recipientId,
                    attempt,
                    "failed",
                );
                const eventResult = await recordCampaignDeliveryEvent(transaction, {
                    organizationId: campaign.organizationId,
                    sourceKey: "campaign-smtp",
                    campaignId: campaign.id,
                    recipientId,
                }, {
                    source: "SMTP",
                    type: classified.providerResponseCode ? "FAILED" : "UNKNOWN",
                    sourceVerified: classified.providerResponseCode !== null,
                    dedupeKey,
                    smtpCode: classified.providerResponseCode,
                    retryable: retryDelay !== null,
                    occurredAt: failedAt,
                }, failedAt);
                if (!eventResult.recorded) {
                    console.warn("Campaign SMTP delivery event was not recorded.", {
                        recipientId,
                        dedupeKeyPrefix: dedupeKey.slice(0, 64),
                    });
                }
            }
        });
        if (classified.errorCode === "MAILBOX_AUTH" || classified.errorCode === "TRANSIENT") {
            const breakerThreshold = envVars.MAILHUB_CAMPAIGN_MAILBOX_AUTH_BREAKER_THRESHOLD
                ?? CAMPAIGN_MAILBOX_AUTH_BREAKER_THRESHOLD;
            const recent = await prisma.campaignDeliveryAttempt.findMany({
                where: { campaignId: campaign.id },
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                take: breakerThreshold,
                select: { errorCode: true },
            });
            if (
                recent.length === breakerThreshold &&
                recent.every((entry) =>
                    entry.errorCode === "MAILBOX_AUTH" || entry.errorCode === "TRANSIENT")
            ) {
                await prisma.campaign.updateMany({
                    where: { id: campaign.id, organizationId: campaign.organizationId, status: { not: "CANCELED" } },
                    data: { status: "PAUSED", completedAt: null },
                });
            }
        }
        if (retryDelay === null) {
            await finishCampaignIfIdle(campaign.id, campaign.organizationId);
            throw new UnrecoverableError(
                classified.errorCode === "PERMANENT_RECIPIENT"
                    ? "Recipient address was permanently rejected."
                    : classified.errorCode === "MAILBOX_AUTH"
                        ? "Mailbox authentication failed."
                        : "Campaign delivery failed.",
            );
        }
        const retryAt = new Date(Date.now() + retryDelay);
        await prisma.campaignOutbox.updateMany({
            where: {
                id: job.data.outboxId,
                campaignId: campaign.id,
                campaign: { organizationId: job.data.organizationId },
            },
            data: { availableAt: retryAt, lastErrorCode: "DELIVERY_RETRY" },
        });
        await job.moveToDelayed(retryAt.getTime(), job.token);
        throw new DelayedError();
    }
}

async function processOutboxJob(
    job: Job<CampaignJob>,
    emailProvider: CampaignEmailProvider,
    scope?: CampaignWorkerScope,
): Promise<void> {
    console.info("Campaign job picked up.", {
        jobId: job.id,
        outboxId: job.data.outboxId,
    });
    const outbox = await prisma.campaignOutbox.findFirst({
        where: {
            id: job.data.outboxId,
            ...(job.data.organizationId
                ? { campaign: { organizationId: job.data.organizationId } }
                : {}),
        },
        select: {
            id: true,
            campaignId: true,
            recipientId: true,
            type: true,
            campaign: { select: { organizationId: true } },
        },
    });
    if (!outbox) {
        console.info("Campaign job skipped.", { jobId: job.id, reason: "outbox_not_found" });
        return;
    }
    if (scope && !isCampaignWorkerJobAllowed(
        scope,
        outbox.campaign.organizationId,
        outbox.campaignId,
        outbox.recipientId,
    )) {
        throw new Error("Campaign job is outside the isolated worker scope.");
    }
    if (job.data.organizationId && job.data.organizationId !== outbox.campaign.organizationId) {
        console.info("Campaign job skipped.", { jobId: job.id, reason: "organization_mismatch" });
        return;
    }
    job.data.organizationId = outbox.campaign.organizationId;
    await prisma.campaignOutbox.updateMany({
        where: {
            id: outbox.id,
            status: "PUBLISHED",
            lastErrorCode: { in: ["DAILY_LIMIT_DELAY", "RATE_LIMIT_DELAY"] },
            campaign: { organizationId: job.data.organizationId },
        },
        data: { lastErrorCode: null },
    });
    try {
        await processCampaignOutbox({
            campaignId: outbox.campaignId,
            recipientId: outbox.recipientId,
            type: outbox.type,
            organizationId: outbox.campaign.organizationId,
        }, {
            dispatchCampaign: (campaignId, organizationId) => dispatchCampaign(campaignId, organizationId, scope),
            sendRecipient: (recipientId, organizationId) => {
                job.data.organizationId = organizationId;
                return sendRecipient(recipientId, job, emailProvider, scope);
            },
        }, outbox.campaign.organizationId);
    } catch (error) {
        if (error instanceof DelayedError) {
            console.info("Campaign job deferred.", {
                jobId: job.id,
                reason: "campaign_not_ready_or_send_limit",
            });
        }
        throw error;
    }

    if (outbox.type === "SEND_RECIPIENT" && outbox.recipientId) {
        const recipient = await prisma.campaignRecipient.findFirst({
            where: { id: outbox.recipientId, campaign: { organizationId: job.data.organizationId } },
            select: { status: true, lastErrorCode: true },
        });
        if (recipient && ["SENT", "OPENED", "CLICKED", "REPLIED"].includes(recipient.status)) {
            console.info("Campaign job succeeded.", { jobId: job.id, category: "recipient_sent" });
        } else if (recipient && ["FAILED", "BOUNCED"].includes(recipient.status)) {
            console.error("Campaign job failed.", {
                jobId: job.id,
                category: recipient.lastErrorCode ?? "delivery_failed",
            });
        } else {
            console.info("Campaign job skipped.", {
                jobId: job.id,
                reason: recipient ? `recipient_${recipient.status.toLowerCase()}` : "recipient_not_found",
            });
        }
        return;
    }

    const campaign = await prisma.campaign.findFirst({
        where: { id: outbox.campaignId, organizationId: job.data.organizationId },
        select: { status: true },
    });
    if (campaign?.status === "RUNNING") {
        console.info("Campaign job succeeded.", { jobId: job.id, category: "campaign_dispatched" });
    } else {
        console.info("Campaign job skipped.", {
            jobId: job.id,
            reason: campaign ? `campaign_${campaign.status.toLowerCase()}` : "campaign_not_found",
        });
    }
}

async function waitForIsolatedQueueToDrain(
    queue: Queue<CampaignJob>,
    timeoutMs: number,
): Promise<Record<string, number>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const counts = await queue.getJobCounts(
            "waiting",
            "active",
            "delayed",
            "failed",
            "completed",
            "waiting-children",
        );
        if (
            counts.waiting === 0 &&
            counts.active === 0 &&
            counts.delayed === 0 &&
            counts["waiting-children"] === 0
        ) {
            return counts;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new AppError(status.SERVICE_UNAVAILABLE, "Isolated campaign queue did not drain before its timeout.");
}

function assertIsolatedQueueSucceeded(counts: Record<string, number>): void {
    if ((counts.failed ?? 0) > 0) {
        throw new AppError(status.SERVICE_UNAVAILABLE, "An isolated campaign job failed; remaining sends were stopped.");
    }
}

export async function runIsolatedCampaigns(
    options: IsolatedCampaignRunOptions,
): Promise<IsolatedCampaignRunSummary> {
    assertCampaignWorkerAllowed(envVars, "separate");
    if (
        !options.organizationId ||
        options.campaignIds.length === 0 ||
        new Set(options.campaignIds).size !== options.campaignIds.length ||
        options.allowedRecipientEmails.length === 0
    ) {
        throw new AppError(status.BAD_REQUEST, "The isolated campaign scope is invalid.");
    }

    const campaignIds = [...options.campaignIds];
    const recipientEmails = new Set(options.allowedRecipientEmails.map((email) => email.trim().toLowerCase()));
    if (recipientEmails.size !== options.allowedRecipientEmails.length) {
        throw new AppError(status.BAD_REQUEST, "The isolated recipient scope contains duplicate addresses.");
    }

    const now = new Date();
    const campaigns = await prisma.campaign.findMany({
        where: { id: { in: campaignIds }, organizationId: options.organizationId },
        select: {
            id: true,
            organizationId: true,
            name: true,
            status: true,
            scheduledAt: true,
            mailbox: { select: { email: true } },
            recipients: {
                orderBy: { id: "asc" },
                select: {
                    id: true,
                    status: true,
                    contact: { select: { email: true } },
                },
            },
        },
    });
    if (campaigns.length !== campaignIds.length) {
        throw new AppError(status.NOT_FOUND, "An isolated campaign was not found in the requested workspace.");
    }

    const recipientIds = new Set<string>();
    for (const campaign of campaigns) {
        if (!["QUEUED", "SCHEDULED", "RUNNING"].includes(campaign.status)) {
            throw new AppError(status.CONFLICT, "An isolated campaign is not in a sendable state.");
        }
        if (campaign.scheduledAt && campaign.scheduledAt.getTime() > now.getTime()) {
            throw new AppError(status.CONFLICT, "An isolated campaign is not due yet.");
        }
        const outsideRecipient = campaign.recipients.some(({ contact }) =>
            !recipientEmails.has(contact.email.trim().toLowerCase()),
        );
        if (outsideRecipient) {
            console.error("Isolated campaign preflight blocked.", {
                campaignId: campaign.id,
                reason: "recipient_outside_isolated_scope",
            });
            throw new AppError(status.CONFLICT, "An isolated campaign contains a recipient outside its isolated scope.");
        }
        for (const recipient of campaign.recipients) {
            if (recipient.status === "PROCESSING") {
                throw new AppError(status.CONFLICT, "An isolated campaign has a recipient already processing.");
            }
            if (["PENDING", "QUEUED", "RETRYING"].includes(recipient.status)) {
                recipientIds.add(recipient.id);
            }
        }
        console.info("Isolated campaign recipients verified.", {
            campaignId: campaign.id,
            sender: campaign.mailbox?.email ?? "unconfigured",
            recipients: campaign.recipients.map(({ contact }) => contact.email),
        });
    }
    const customerMembership = await prisma.membership.findFirst({
        where: {
            organizationId: options.organizationId,
            removedAt: null,
            user: { accountType: "CUSTOMER" },
        },
        select: { id: true },
    });
    if (!customerMembership) {
        throw new AppError(status.FORBIDDEN, "Isolated campaign sending is restricted to a customer workspace.");
    }

    const settings = await prisma.mailHubSettings.findUnique({
        where: { organizationId: options.organizationId },
        select: { dailySendLimit: true, ratePerMinute: true },
    });
    const sendLimits = resolveCampaignSendLimits(settings, true, {
        customerDailySendLimit: Math.min(envVars.MAILHUB_DEFAULT_DAILY_SEND_LIMIT, 100),
        customerRatePerMinute: Math.min(envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE, 5),
        staffRatePerMinute: 5,
    });
    const dailySendLimit = sendLimits.dailySendLimit ?? 100;
    const currentUtcDayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const nextUtcDayStart = new Date(currentUtcDayStart.getTime() + 24 * 60 * 60 * 1000);
    const alreadySubmittedToday = await prisma.campaignRecipient.count({
        where: {
            campaign: { organizationId: options.organizationId },
            OR: [
                {
                    status: { in: ["SENT", "OPENED", "CLICKED", "REPLIED"] },
                    sentAt: { gte: currentUtcDayStart, lt: nextUtcDayStart },
                },
                {
                    status: "PROCESSING",
                    startedAt: { gte: currentUtcDayStart, lt: nextUtcDayStart },
                },
            ],
        },
    });
    if (alreadySubmittedToday + recipientIds.size > dailySendLimit) {
        throw new AppError(status.TOO_MANY_REQUESTS, "The remaining daily send allowance is insufficient for this isolated run.");
    }

    const scope: CampaignWorkerScope = {
        organizationId: options.organizationId,
        campaignIds: new Set(campaignIds),
        recipientIds,
        recipientEmails,
        dailySendLimit,
        ratePerMinute: Math.min(sendLimits.ratePerMinute ?? 5, 5),
    };
    const emailProvider = createCampaignEmailProvider(envVars, {
        send: (...args) => MailboxEmailService.send(...args),
    });
    if (!envVars.MAILHUB_UNSUBSCRIBE_TOKEN_KEY) {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign unsubscribe encryption is not configured.");
    }
    publicOrigin("MAILHUB_PUBLIC_URL", "Campaign unsubscribe page URL");
    publicOrigin("MAILHUB_PUBLIC_API_URL", "Campaign unsubscribe API URL");

    const runId = randomUUID().replace(/-/g, "");
    const queueName = `mailhub-marketing-isolated-${runId}`;
    const connection = createCampaignQueueConnection();
    const queue = new Queue<CampaignJob>(queueName, { connection });
    const worker = new Worker<CampaignJob>(
        queueName,
        (job) => processOutboxJob(job, emailProvider, scope),
        { connection, concurrency: 1, limiter: { max: scope.ratePerMinute, duration: 60_000 } },
    );
    const reportRedisError = (error: Error) => {
        if (reportRedisUnavailable(error)) return;
        console.error("Isolated campaign queue connection error.", { errorType: safeErrorType(error) });
    };
    connection.on("error", reportRedisError);
    queue.on("error", reportRedisError);
    worker.on("error", reportRedisError);
    worker.on("failed", (job, error) => {
        console.error("Isolated campaign job failed.", {
            jobId: job?.id,
            category: safeErrorType(error),
        });
    });

    let readinessTimeout: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]),
            new Promise<never>((_, reject) => {
                readinessTimeout = setTimeout(() => reject(new Error("Redis readiness timeout.")), 15_000);
            }),
        ]);
        if (await queue.isPaused()) {
            throw new AppError(status.SERVICE_UNAVAILABLE, "The isolated campaign queue is unexpectedly paused.");
        }
        const beforeCounts = await queue.getJobCounts(
            "waiting",
            "active",
            "delayed",
            "failed",
            "completed",
            "waiting-children",
        );
        console.info("Isolated campaign worker connected.", {
            queueName,
            redisHost: campaignQueueRedisHost(),
            mode: envVars.NODE_ENV,
            campaignCount: campaignIds.length,
            recipientCount: recipientIds.size,
            maxPerDay: scope.dailySendLimit,
            maxPerMinute: scope.ratePerMinute,
        });

        for (const campaign of campaigns) {
            const outbox = await prisma.campaignOutbox.upsert({
                where: { idempotencyKey: `campaign:${campaign.id}` },
                create: {
                    campaignId: campaign.id,
                    type: "DISPATCH_CAMPAIGN",
                    idempotencyKey: `campaign:${campaign.id}`,
                    availableAt: now,
                },
                update: {
                    status: "PENDING",
                    availableAt: now,
                    publishedAt: null,
                    lastErrorCode: null,
                },
                select: { id: true },
            });
            await queue.add("DISPATCH_CAMPAIGN", {
                outboxId: outbox.id,
                organizationId: options.organizationId,
            }, {
                jobId: `${runId}-dispatch-${campaign.id}`,
                attempts: 5,
                backoff: { type: "exponential", delay: 30_000 },
                removeOnComplete: false,
                removeOnFail: false,
            });
            await prisma.campaignOutbox.updateMany({
                where: { id: outbox.id, campaignId: campaign.id },
                data: { status: "PUBLISHED", publishedAt: new Date(), lastErrorCode: null },
            });
        }

        const dispatchCounts = await waitForIsolatedQueueToDrain(queue, 10 * 60_000);
        assertIsolatedQueueSucceeded(dispatchCounts);

        const activeRecipients = await prisma.campaignRecipient.findMany({
            where: {
                id: { in: [...recipientIds] },
                campaignId: { in: campaignIds },
                campaign: { organizationId: options.organizationId },
                status: { in: ["PENDING", "QUEUED", "RETRYING"] },
            },
            select: {
                id: true,
                campaignId: true,
                contact: { select: { email: true } },
            },
        });
        if (activeRecipients.some(({ contact }) =>
            !recipientEmails.has(contact.email.trim().toLowerCase()),
        )) {
            throw new AppError(status.CONFLICT, "An isolated campaign recipient changed outside the approved scope.");
        }
        if (activeRecipients.length > 0) {
            await prisma.campaignOutbox.createMany({
                data: activeRecipients.map((recipient) => ({
                    campaignId: recipient.campaignId,
                    recipientId: recipient.id,
                    idempotencyKey: `recipient-${recipient.id}`,
                    type: "SEND_RECIPIENT",
                    availableAt: new Date(),
                })),
                skipDuplicates: true,
            });
            const recipientOutboxes = await prisma.campaignOutbox.findMany({
                where: {
                    campaignId: { in: campaignIds },
                    recipientId: { in: activeRecipients.map(({ id }) => id) },
                    type: "SEND_RECIPIENT",
                    recipient: { is: { status: { in: ["PENDING", "QUEUED", "RETRYING"] } } },
                },
                select: { id: true, campaignId: true, recipientId: true },
            });
            for (const outbox of recipientOutboxes) {
                if (!outbox.recipientId || !scope.recipientIds.has(outbox.recipientId) ||
                    !scope.campaignIds.has(outbox.campaignId)) {
                    throw new AppError(status.CONFLICT, "An isolated recipient job is outside the approved scope.");
                }
                await prisma.campaignOutbox.updateMany({
                    where: { id: outbox.id, campaignId: { in: campaignIds } },
                    data: { status: "PENDING", availableAt: new Date(), publishedAt: null, lastErrorCode: null },
                });
                await queue.add("SEND_RECIPIENT", {
                    outboxId: outbox.id,
                    organizationId: options.organizationId,
                }, {
                    jobId: `${runId}-recipient-${outbox.recipientId}`,
                    attempts: 5,
                    backoff: { type: "exponential", delay: 30_000 },
                    removeOnComplete: false,
                    removeOnFail: false,
                });
                await prisma.campaignOutbox.updateMany({
                    where: { id: outbox.id, campaignId: { in: campaignIds } },
                    data: { status: "PUBLISHED", publishedAt: new Date(), lastErrorCode: null },
                });
            }
        }

        const afterCounts = await waitForIsolatedQueueToDrain(queue, 10 * 60_000);
        assertIsolatedQueueSucceeded(afterCounts);
        console.info("Isolated campaign run completed.", {
            queueName,
            campaignIds,
            recipientCount: recipientIds.size,
            queueCounts: afterCounts,
        });
        return {
            queueName,
            campaignIds,
            recipientCount: recipientIds.size,
            beforeCounts,
            afterCounts,
        };
    } finally {
        if (readinessTimeout) clearTimeout(readinessTimeout);
        await Promise.allSettled([worker.close(), queue.close()]);
        if (connection.status !== "end") await connection.quit().catch(() => connection.disconnect());
    }
}

export async function startCampaignWorker(
    processMode: "embedded" | "separate",
): Promise<{
    close: () => Promise<void>;
}> {
    assertCampaignWorkerAllowed(envVars, processMode);
    console.info("Campaign worker starting.", {
        mode: envVars.CAMPAIGN_WORKER_MODE,
        processMode,
        queueName: QUEUE_NAME,
    });
    const emailProvider = createCampaignEmailProvider(envVars, {
        send: (...args) => MailboxEmailService.send(...args),
    });
    if (!envVars.MAILHUB_UNSUBSCRIBE_TOKEN_KEY) {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign unsubscribe encryption is not configured.");
    }
    publicOrigin("MAILHUB_PUBLIC_URL", "Campaign unsubscribe page URL");
    publicOrigin("MAILHUB_PUBLIC_API_URL", "Campaign unsubscribe API URL");
    const connection = createCampaignQueueConnection();
    const queue = new Queue<CampaignJob>(QUEUE_NAME, { connection });
    const concurrency = envVars.MAILHUB_CAMPAIGN_WORKER_CONCURRENCY ?? 4;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20 ||
        !Number.isInteger(envVars.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? 60) ||
        (envVars.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? 60) < 1 ||
        (envVars.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? 60) > 600) {
        await queue.close();
        await connection.quit();
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign worker limits are invalid.");
    }
    const worker = new Worker<CampaignJob>(
        QUEUE_NAME,
        (job) => processOutboxJob(job, emailProvider),
        {
            connection,
            concurrency,
            limiter: { max: 600, duration: 60_000 },
        },
    );
    const reportRedisError = (error: Error) => {
        if (reportRedisUnavailable(error)) return;
        console.error("Campaign queue connection error.", { errorType: safeErrorType(error) });
    };
    connection.on("error", reportRedisError);
    queue.on("error", reportRedisError);
    worker.on("error", reportRedisError);
    let publishing = false;
    let recovering = false;
    let checkingReadiness = false;
    let closed = false;
    const publish = async () => {
        if (publishing || closed || connection.status !== "ready") return;
        publishing = true;
        try {
            await publishOutbox(queue);
        } catch (error) {
            console.error("Campaign outbox dispatch failed.", {
                errorType: safeErrorType(error),
            });
        } finally {
            publishing = false;
        }
    };
    const recover = async () => {
        if (recovering || closed || connection.status !== "ready") return;
        recovering = true;
        try {
            const recoveredCount = await recoverMissingCampaignQueueJobs(queue);
            if (recoveredCount > 0) {
                console.warn("Campaign recovery requeued missing jobs.", { recoveredCount });
            }
        } catch (error) {
            console.error("Campaign job recovery failed.", {
                category: safeErrorType(error),
            });
        } finally {
            recovering = false;
        }
    };
    const timer = setInterval(() => { void publish(); }, 2_000);
    const recoveryTimer = setInterval(() => { void recover(); }, 60_000);
    CampaignDsnIngestionService.start();
    worker.on("failed", (job, error) => {
        console.error("Campaign job failed.", {
            jobId: job?.id,
            category: safeErrorType(error),
        });
    });
    const onRedisReady = async () => {
        if (closed || checkingReadiness) return;
        checkingReadiness = true;
        markRedisReady();
        try {
            await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]);
            if (closed) return;
            console.info("Campaign worker connected.", {
                queueName: QUEUE_NAME,
                redisHost: campaignQueueRedisHost(),
                mode: envVars.CAMPAIGN_WORKER_MODE,
                processMode,
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                emailProvider: envVars.MAILHUB_CAMPAIGN_EMAIL_PROVIDER ?? "smtp",
            });
            await recover();
            await publish();
        } catch (error) {
            if (!closed) {
                console.error("Campaign worker readiness check failed.", {
                    errorType: safeErrorType(error),
                });
            }
        } finally {
            checkingReadiness = false;
        }
    };
    const redisReadyListener = () => { void onRedisReady(); };
    connection.on("ready", redisReadyListener);
    if (connection.status === "ready") redisReadyListener();

    return {
        async close() {
            if (closed) return;
            closed = true;
            clearInterval(timer);
            clearInterval(recoveryTimer);
            connection.off("ready", redisReadyListener);
            try {
                await CampaignDsnIngestionService.stop();
                await worker.close();
            } finally {
                try {
                    await queue.close();
                } finally {
                    if (connection.status !== "end") {
                        await connection.quit().catch(() => connection.disconnect());
                    }
                }
            }
        },
    };
}
