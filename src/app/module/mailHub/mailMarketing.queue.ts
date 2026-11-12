import { Queue, Worker, type Job } from "bullmq";
import IORedis from "ioredis";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";
import { MailboxEmailService } from "./mailbox.email.service";
import { createUnsubscribeToken, decryptUnsubscribeToken } from "./mailMarketing.service";

const QUEUE_NAME = "mailhub-marketing";
const OUTBOX_BATCH_SIZE = 50;
const CONTACT_BATCH_SIZE = 500;
const ACTIVE_RECIPIENT_STATUSES = ["PENDING", "QUEUED", "PROCESSING", "RETRYING"] as const;

interface CampaignJob {
    outboxId: string;
}

function safeErrorType(error: unknown): string {
    if (error instanceof AppError) return "AppError";
    if (!(error instanceof Error)) return "UnknownError";
    const type = error.constructor.name;
    return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(type) ? type : "Error";
}

function redisConnection() {
    const url = process.env.MAILHUB_REDIS_URL ?? process.env.REDIS_URL;
    if (!url) throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue is not configured.");
    try {
        return new IORedis(url, {
            maxRetriesPerRequest: null,
            enableReadyCheck: false,
            connectTimeout: 10_000,
        });
    } catch {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue is not configured.");
    }
}

function publicOrigin(environmentName: string, label: string): string {
    const configured = process.env[environmentName];
    let url: URL;
    try {
        if (!configured) throw new Error();
        url = new URL(configured);
    } catch {
        throw new AppError(status.SERVICE_UNAVAILABLE, `${label} is not configured.`);
    }
    if (
        (url.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && url.protocol === "http:")) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
    ) {
        throw new AppError(status.SERVICE_UNAVAILABLE, `${label} is invalid.`);
    }
    return url.origin;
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
        select: { id: true, type: true },
    });
    for (const entry of entries) {
        const claimed = await prisma.campaignOutbox.updateMany({
            where: { id: entry.id, status: "PENDING" },
            data: { status: "PROCESSING", attempts: { increment: 1 } },
        });
        if (claimed.count !== 1) continue;
        try {
            await queue.add(entry.type, { outboxId: entry.id }, {
                jobId: entry.id,
                attempts: 5,
                backoff: { type: "exponential", delay: 30_000 },
                removeOnComplete: { age: 7 * 24 * 60 * 60 },
                removeOnFail: { age: 30 * 24 * 60 * 60 },
            });
            await prisma.campaignOutbox.update({
                where: { id: entry.id },
                data: { status: "PUBLISHED", publishedAt: new Date(), lastErrorCode: null },
            });
        } catch {
            await prisma.campaignOutbox.update({
                where: { id: entry.id },
                data: {
                    status: "PENDING",
                    availableAt: new Date(Date.now() + 30_000),
                    lastErrorCode: "QUEUE_PUBLISH_FAILED",
                },
            });
        }
    }
}

async function finishCampaignIfIdle(campaignId: string): Promise<void> {
    const activeCount = await prisma.campaignRecipient.count({
        where: { campaignId, status: { in: [...ACTIVE_RECIPIENT_STATUSES] } },
    });
    if (activeCount > 0) return;
    const [recipientCount, failedCount] = await prisma.$transaction([
        prisma.campaignRecipient.count({ where: { campaignId } }),
        prisma.campaignRecipient.count({ where: { campaignId, status: { in: ["FAILED", "BOUNCED"] } } }),
    ]);
    await prisma.campaign.updateMany({
        where: { id: campaignId, status: "RUNNING" },
        data: {
            status: recipientCount > 0 && failedCount === recipientCount ? "FAILED" : "COMPLETED",
            completedAt: new Date(),
        },
    });
}

async function dispatchCampaign(campaignId: string): Promise<void> {
    const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: {
            id: true,
            organizationId: true,
            status: true,
            scheduledAt: true,
            selectedLists: { select: { listId: true } },
        },
    });
    if (!campaign || !["QUEUED", "SCHEDULED", "RUNNING"].includes(campaign.status)) return;
    if (campaign.scheduledAt && campaign.scheduledAt.getTime() > Date.now()) return;

    await prisma.campaign.updateMany({
        where: { id: campaignId, status: { in: ["QUEUED", "SCHEDULED"] } },
        data: { status: "RUNNING", startedAt: new Date() },
    });
    const listIds = campaign.selectedLists.map((item) => item.listId);
    if (listIds.length === 0) {
        await finishCampaignIfIdle(campaignId);
        return;
    }

    let cursor: string | undefined;
    while (true) {
        const contacts = await prisma.contact.findMany({
            where: {
                organizationId: campaign.organizationId,
                status: "ACTIVE",
                marketingConsentAt: { not: null },
                listMemberships: { some: { listId: { in: listIds } } },
                suppressions: { none: { organizationId: campaign.organizationId } },
            },
            orderBy: { id: "asc" },
            take: CONTACT_BATCH_SIZE,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            select: { id: true },
        });
        if (contacts.length === 0) break;
        await prisma.campaignRecipient.createMany({
            data: contacts.map((contact) => ({
                campaignId,
                contactId: contact.id,
                status: "QUEUED",
                queuedAt: new Date(),
            })),
            skipDuplicates: true,
        });
        cursor = contacts[contacts.length - 1].id;
        if (contacts.length < CONTACT_BATCH_SIZE) break;
    }

    let recipientCursor: string | undefined;
    while (true) {
        const recipients = await prisma.campaignRecipient.findMany({
            where: {
                campaignId,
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
    await finishCampaignIfIdle(campaignId);
}

function renderText(html: string): string {
    return html
        .replace(/<\s*br\s*\/?>/gi, "\n")
        .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
}

async function getOrCreateUnsubscribeToken(
    context: { organizationId: string; contactId: string; campaignRecipientId: string },
): Promise<string> {
    const existing = await prisma.unsubscribeToken.findUnique({
        where: { campaignRecipientId: context.campaignRecipientId },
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
            const raced = await prisma.unsubscribeToken.findUnique({
                where: { campaignRecipientId: context.campaignRecipientId },
                select: { tokenCiphertext: true, tokenNonce: true, tokenAuthTag: true },
            });
            if (raced) return decryptUnsubscribeToken(raced, context);
        }
        throw new AppError(status.INTERNAL_SERVER_ERROR, "Unsubscribe token could not be stored.");
    }
}

async function sendRecipient(recipientId: string, job: Job<CampaignJob>): Promise<void> {
    const recipient = await prisma.campaignRecipient.findUnique({
        where: { id: recipientId },
        include: { campaign: { include: { emailTemplate: true } }, contact: true },
    });
    if (!recipient) return;
    if (["SENT", "OPENED", "CLICKED", "REPLIED", "FAILED", "UNSUBSCRIBED"].includes(recipient.status)) return;
    const campaign = recipient.campaign;
    const contact = recipient.contact;
    if (
        !campaign.mailboxId ||
        !campaign.emailTemplate ||
        contact.status !== "ACTIVE" ||
        !contact.marketingConsentAt
    ) {
        await prisma.campaignRecipient.update({
            where: { id: recipientId },
            data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
        });
        await finishCampaignIfIdle(campaign.id);
        return;
    }
    const suppression = await prisma.suppression.findUnique({
        where: { organizationId_email: { organizationId: campaign.organizationId, email: contact.email } },
        select: { id: true },
    });
    if (suppression) {
        await prisma.campaignRecipient.update({
            where: { id: recipientId },
            data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
        });
        await finishCampaignIfIdle(campaign.id);
        return;
    }

    const claimed = await prisma.campaignRecipient.updateMany({
        where: { id: recipientId, status: { in: ["PENDING", "QUEUED", "RETRYING", "PROCESSING"] } },
        data: { status: "PROCESSING", attemptCount: { increment: 1 }, startedAt: new Date() },
    });
    if (claimed.count !== 1) return;
    const attempt = recipient.attemptCount + 1;
    try {
        const currentContact = await prisma.contact.findFirst({
            where: {
                id: contact.id,
                organizationId: campaign.organizationId,
                status: "ACTIVE",
                marketingConsentAt: { not: null },
            },
            select: { id: true, email: true },
        });
        if (!currentContact) {
            await prisma.campaignRecipient.update({
                where: { id: recipientId },
                data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
            });
            await finishCampaignIfIdle(campaign.id);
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
            await prisma.campaignRecipient.update({
                where: { id: recipientId },
                data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
            });
            await finishCampaignIfIdle(campaign.id);
            return;
        }
        const stillProcessing = await prisma.campaignRecipient.findFirst({
            where: { id: recipientId, status: "PROCESSING" },
            select: { id: true },
        });
        if (!stillProcessing) return;
        const unsubscribeToken = await getOrCreateUnsubscribeToken({
            organizationId: campaign.organizationId,
            contactId: currentContact.id,
            campaignRecipientId: recipientId,
        });
        const unsubscribeUrl = unsubscribePageUrl(unsubscribeToken);
        const oneClickUnsubscribeUrl = unsubscribeApiUrl(unsubscribeToken);
        const subject = campaign.subjectLine ?? campaign.emailTemplate.subject;
        const bodyHtml = campaign.emailTemplate.bodyHtml;
        const html = `${bodyHtml}<hr><p>You received this email because you consented to marketing messages. <a href="${unsubscribeUrl}">Unsubscribe</a></p>`;
        const text = `${campaign.emailTemplate.bodyText ?? renderText(bodyHtml)}\n\nUnsubscribe: ${unsubscribeUrl}`;
        const result = await MailboxEmailService.send(campaign.organizationId, campaign.mailboxId, {
            mode: "new",
            to: [currentContact.email],
            cc: [],
            bcc: [],
            subject,
            html,
            text,
            attachments: [],
            marketingUnsubscribeUrl: oneClickUnsubscribeUrl,
        });
        if (result.rejectedRecipients.length > 0 || !result.acceptedRecipients.length) {
            await prisma.campaignRecipient.update({
                where: { id: recipientId },
                data: { status: "FAILED", lastErrorCode: "SMTP_REJECTED" },
            });
            await finishCampaignIfIdle(campaign.id);
            return;
        }
        await prisma.campaignRecipient.update({
            where: { id: recipientId },
            data: {
                status: "SENT",
                sentAt: new Date(),
                providerMessageId: result.messageId,
                lastErrorCode: null,
            },
        });
        await finishCampaignIfIdle(campaign.id);
    } catch (error) {
        const attempts = typeof job.opts.attempts === "number" ? job.opts.attempts : 1;
        const exhausted = job.attemptsMade + 1 >= attempts;
        await prisma.campaignRecipient.update({
            where: { id: recipientId },
            data: {
                status: exhausted ? "FAILED" : "RETRYING",
                lastErrorCode: error instanceof AppError && error.statusCode === status.SERVICE_UNAVAILABLE
                    ? "DELIVERY_CONFIGURATION"
                    : exhausted ? "DELIVERY_FAILED" : "DELIVERY_RETRY",
            },
        });
        if (exhausted) await finishCampaignIfIdle(campaign.id);
        throw new Error(exhausted ? "Campaign delivery failed." : `Campaign delivery attempt ${attempt} failed.`);
    }
}

async function processOutboxJob(job: Job<CampaignJob>): Promise<void> {
    const outbox = await prisma.campaignOutbox.findUnique({
        where: { id: job.data.outboxId },
        select: { id: true, campaignId: true, recipientId: true, type: true },
    });
    if (!outbox) return;
    if (outbox.type === "DISPATCH_CAMPAIGN") {
        await dispatchCampaign(outbox.campaignId);
        return;
    }
    if (outbox.recipientId) await sendRecipient(outbox.recipientId, job);
}

export async function startCampaignWorker(): Promise<{
    close: () => Promise<void>;
}> {
    if (process.env.NODE_ENV !== "production" || process.env.MAILHUB_CAMPAIGN_WORKER_ENABLED !== "true") {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign delivery worker is disabled outside explicitly enabled production.");
    }
    if (!/^[0-9a-fA-F]{64}$/.test(process.env.MAILHUB_UNSUBSCRIBE_TOKEN_KEY ?? "")) {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign unsubscribe encryption is not configured.");
    }
    publicOrigin("MAILHUB_PUBLIC_URL", "Campaign unsubscribe page URL");
    publicOrigin("MAILHUB_PUBLIC_API_URL", "Campaign unsubscribe API URL");
    const connection = redisConnection();
    const queue = new Queue<CampaignJob>(QUEUE_NAME, { connection });
    const concurrency = Number(process.env.MAILHUB_CAMPAIGN_WORKER_CONCURRENCY ?? "4");
    const rateLimit = Number(process.env.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? "60");
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20 ||
        !Number.isInteger(rateLimit) || rateLimit < 1 || rateLimit > 600) {
        await queue.close();
        await connection.quit();
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign worker limits are invalid.");
    }
    const worker = new Worker<CampaignJob>(
        QUEUE_NAME,
        processOutboxJob,
        {
            connection,
            concurrency,
            limiter: { max: rateLimit, duration: 60_000 },
        },
    );
    const reportRedisError = (error: Error) => {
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
