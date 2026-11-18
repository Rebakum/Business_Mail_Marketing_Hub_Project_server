import { DelayedError, Queue, Worker, type Job } from "bullmq";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { envVars } from "@/app/config/env";
import { prisma } from "@/app/lib/prisma";
import { MailboxEmailService } from "./mailbox.email.service";
import {
    assertCampaignWorkerAllowed,
    campaignSendDisposition,
    validateCampaignPublicOrigin,
} from "./campaignWorkerPolicy";
import {
    delayCampaignJobUntil,
    getCampaignThrottleUntil,
    MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
} from "./mailMarketing.limits";
import {
    createUnsubscribeToken,
    decryptUnsubscribeToken,
    renderCampaignEmail,
} from "./mailMarketing.service";
import { processCampaignOutbox } from "./campaignWorkerProcessing";
import { resolveCampaignSendLimits } from "./mailHubSendLimits";
import { isValidCampaignEmail } from "./campaignSnapshot";
import {
    createCampaignEmailProvider,
    type CampaignEmailProvider,
} from "./campaignEmailProvider";
import {
    CAMPAIGN_QUEUE_NAME,
    createCampaignQueueConnection,
    reportRedisUnavailable,
} from "./campaignQueue";

const QUEUE_NAME = CAMPAIGN_QUEUE_NAME;
const OUTBOX_BATCH_SIZE = 50;
const CONTACT_BATCH_SIZE = 500;
const ACTIVE_RECIPIENT_STATUSES = ["PENDING", "QUEUED", "PROCESSING", "RETRYING"] as const;

interface CampaignJob {
    outboxId: string;
    organizationId: string;
}

function safeErrorType(error: unknown): string {
    if (error instanceof AppError) return "AppError";
    if (!(error instanceof Error)) return "UnknownError";
    const type = error.constructor.name;
    return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(type) ? type : "Error";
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
                jobId: entry.idempotencyKey,
                attempts: 5,
                backoff: { type: "exponential", delay: 30_000 },
                removeOnComplete: { age: 7 * 24 * 60 * 60 },
                removeOnFail: { age: 30 * 24 * 60 * 60 },
            });
            await prisma.campaignOutbox.updateMany({
                where: { id: entry.id, campaign: { organizationId: entry.campaign.organizationId } },
                data: { status: "PUBLISHED", publishedAt: new Date(), lastErrorCode: null },
            });
        } catch {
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

async function finishCampaignIfIdle(campaignId: string, organizationId: string): Promise<void> {
    const activeCount = await prisma.campaignRecipient.count({
        where: {
            campaignId,
            campaign: { organizationId },
            status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
        },
    });
    if (activeCount > 0) return;
    const [recipientCount, failedCount] = await prisma.$transaction([
        prisma.campaignRecipient.count({ where: { campaignId, campaign: { organizationId } } }),
        prisma.campaignRecipient.count({
            where: { campaignId, campaign: { organizationId }, status: { in: ["FAILED", "BOUNCED"] } },
        }),
    ]);
    await prisma.campaign.updateMany({
        where: { id: campaignId, organizationId, status: "RUNNING" },
        data: {
            status: recipientCount > 0 && failedCount === recipientCount ? "FAILED" : "COMPLETED",
            completedAt: new Date(),
        },
    });
}

async function dispatchCampaign(campaignId: string, organizationId: string): Promise<void> {
    const campaign = await prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        select: {
            id: true,
            organizationId: true,
            status: true,
            scheduledAt: true,
        },
    });
    if (!campaign || !["QUEUED", "SCHEDULED", "RUNNING"].includes(campaign.status)) return;
    if (campaign.scheduledAt && campaign.scheduledAt.getTime() > Date.now()) return;

    await prisma.campaign.updateMany({
        where: { id: campaignId, organizationId, status: { in: ["QUEUED", "SCHEDULED"] } },
        data: { status: "RUNNING", startedAt: new Date() },
    });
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
): Promise<void> {
    const recipient = await prisma.campaignRecipient.findFirst({
        where: {
            id: recipientId,
            campaign: { organizationId: job.data.organizationId },
        },
        include: { campaign: { include: { emailTemplate: true } }, contact: true },
    });
    if (!recipient) return;
    if (["SENT", "OPENED", "CLICKED", "REPLIED", "FAILED", "UNSUBSCRIBED", "CANCELED"].includes(recipient.status)) return;
    const campaign = recipient.campaign;
    if (campaign.organizationId !== job.data.organizationId) return;
    const contact = recipient.contact;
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
                name: string | null;
                firstName: string | null;
                lastName: string | null;
                company: string | null;
                status: string;
                marketingConsentAt: Date | null;
            }>>`
                SELECT "id", "email", "name", "firstName", "lastName", "company", "status", "marketingConsentAt"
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
            const claimed = await transaction.campaignRecipient.updateMany({
                where: {
                    id: recipientId,
                    campaign: { organizationId: job.data.organizationId },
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
                dailySendLimit: sendLimits.dailySendLimit,
                submittedToday: dailySubmitted,
                ratePerMinute: sendLimits.ratePerMinute ?? envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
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
            const result = await emailProvider.send(campaign.organizationId, campaign.mailboxId!, {
                mode: "new",
                to: [deliveryContact.email],
                cc: [],
                bcc: [],
                subject: rendered.subject,
                html: rendered.html,
                text: rendered.text,
                attachments: [],
                marketingUnsubscribeUrl: oneClickUnsubscribeUrl,
            }, { saveToSent: false });
            if (result.rejectedRecipients.length > 0 || !result.acceptedRecipients.length) {
                await transaction.campaignRecipient.updateMany({
                    where: {
                        id: recipientId,
                        campaign: { organizationId: job.data.organizationId },
                    },
                    data: { status: "FAILED", lastErrorCode: "SMTP_REJECTED" },
                });
                await transaction.campaignDeliveryAttempt.create({
                    data: {
                        campaignId: campaign.id,
                        recipientId,
                        attemptNumber: attempt,
                        status: "FAILED",
                        errorCode: "SMTP_REJECTED",
                        providerMessage: "SMTP rejected one or more recipients.",
                    },
                });
                return { state: "failed" as const };
            }
            await transaction.campaignRecipient.updateMany({
                where: {
                    id: recipientId,
                    campaign: { organizationId: job.data.organizationId },
                },
                data: {
                    status: "SENT",
                    sentAt: new Date(),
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
        if (submission.state === "paused") {
            await delayCampaignJobUntil(job, new Date(Date.now() + 30_000));
        }
        if (submission.state === "canceled") await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        if (submission.state === "sent" || submission.state === "failed" || submission.state === "skipped") {
            await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        }
    } catch (error) {
        if (error instanceof DelayedError) throw error;
        const attempts = typeof job.opts.attempts === "number" ? job.opts.attempts : 1;
        const exhausted = job.attemptsMade + 1 >= attempts;
        const errorCode = error instanceof AppError && error.statusCode === status.SERVICE_UNAVAILABLE
            ? "DELIVERY_CONFIGURATION"
            : exhausted ? "DELIVERY_FAILED" : "DELIVERY_RETRY";
        await prisma.campaignRecipient.updateMany({
            where: {
                id: recipientId,
                campaignId: campaign.id,
                campaign: { organizationId: job.data.organizationId },
                status: { in: [...ACTIVE_RECIPIENT_STATUSES] },
            },
            data: {
                status: exhausted ? "FAILED" : "RETRYING",
                lastErrorCode: errorCode,
                attemptCount: { increment: 1 },
            },
        });
        await prisma.campaignDeliveryAttempt.create({
            data: {
                campaignId: campaign.id,
                recipientId,
                attemptNumber: attempt,
                status: exhausted ? "FAILED" : "RETRYING",
                errorCode,
                providerMessage: errorCode === "DELIVERY_CONFIGURATION"
                    ? "Mailbox delivery configuration is unavailable."
                    : "Delivery attempt failed.",
            },
        });
        if (exhausted) await finishCampaignIfIdle(campaign.id, campaign.organizationId);
        throw new Error(exhausted ? "Campaign delivery failed." : `Campaign delivery attempt ${attempt} failed.`);
    }
}

async function processOutboxJob(
    job: Job<CampaignJob>,
    emailProvider: CampaignEmailProvider,
): Promise<void> {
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
    if (!outbox) return;
    if (job.data.organizationId && job.data.organizationId !== outbox.campaign.organizationId) return;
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
    await processCampaignOutbox({
        campaignId: outbox.campaignId,
        recipientId: outbox.recipientId,
        type: outbox.type,
        organizationId: outbox.campaign.organizationId,
    }, {
        dispatchCampaign,
        sendRecipient: (recipientId, organizationId) => {
            job.data.organizationId = organizationId;
            return sendRecipient(recipientId, job, emailProvider);
        },
    }, outbox.campaign.organizationId);
}

export async function startCampaignWorker(): Promise<{
    close: () => Promise<void>;
}> {
    assertCampaignWorkerAllowed(envVars);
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
    let readinessTimeout: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]),
            new Promise<never>((_, reject) => {
                readinessTimeout = setTimeout(() => reject(new Error("Redis readiness timeout.")), 15_000);
            }),
        ]);
    } catch {
        connection.disconnect();
        await Promise.allSettled([worker.close(), queue.close()]);
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue could not connect to Redis.");
    } finally {
        if (readinessTimeout) clearTimeout(readinessTimeout);
    }
    let publishing = false;
    const publish = async () => {
        if (publishing) return;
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
    const timer = setInterval(() => { void publish(); }, 2_000);
    void publish();
    worker.on("failed", (job, error) => {
        console.error("Campaign queue job failed.", {
            jobId: job?.id,
            errorType: safeErrorType(error),
        });
    });
    return {
        async close() {
            clearInterval(timer);
            await worker.close();
            await queue.close();
            await connection.quit();
        },
    };
}
