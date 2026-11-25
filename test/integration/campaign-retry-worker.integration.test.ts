import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue } from "bullmq";
import { test } from "node:test";
import { prisma } from "../../src/app/lib/prisma";
import { CampaignDetailsService } from "../../src/app/module/mailHub/campaignDetails.service";
import { CAMPAIGN_QUEUE_NAME, createCampaignQueueConnection } from "../../src/app/module/mailHub/campaignQueue";
import { campaignQueueJobId } from "../../src/app/module/mailHub/campaignQueueRecovery";
import { startCampaignWorker } from "../../src/app/module/mailHub/mailMarketing.queue";
import {
    CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS,
    CAMPAIGN_RETRY_DELAYS_MS,
    MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
} from "../../src/app/module/mailHub/mailMarketing.limits";

interface CampaignJob {
    outboxId: string;
    organizationId: string;
}

interface RecipientSeed {
    email: string;
    status?: "QUEUED" | "FAILED";
    attemptCount?: number;
    lastErrorCode?: string | null;
    consent?: boolean;
    contactStatus?: "ACTIVE" | "UNSUBSCRIBED";
    historicalFailure?: boolean;
}

interface FixtureIds {
    organizationId?: string;
    userId?: string;
    mailboxId?: string;
    templateId?: string;
    campaignIds: string[];
    contactIds: string[];
}

const fixtures: FixtureIds[] = [];

async function createFixture(
    label: string,
    recipients: RecipientSeed[],
    campaignStatus: "RUNNING" | "FAILED" = "RUNNING",
) {
    const suffix = randomUUID().replace(/-/g, "");
    const ids: FixtureIds = { campaignIds: [], contactIds: [] };
    fixtures.push(ids);

    const organization = await prisma.organization.create({
        data: { name: `Worker test ${label}`, slug: `worker-test-${suffix}` },
        select: { id: true },
    });
    ids.organizationId = organization.id;

    const user = await prisma.user.create({
        data: { email: `worker-${suffix}@example.invalid`, name: "Worker Integration Test" },
        select: { id: true },
    });
    ids.userId = user.id;

    const mailbox = await prisma.mailbox.create({
        data: {
            organizationId: organization.id,
            createdById: user.id,
            email: `mailbox-${suffix}@example.invalid`,
            provider: "mock",
            connectionConfig: {},
        },
        select: { id: true },
    });
    ids.mailboxId = mailbox.id;

    const template = await prisma.emailTemplate.create({
        data: {
            organizationId: organization.id,
            name: "Worker integration template",
            subject: "Synthetic delivery test",
            bodyHtml: "<p>Not a real email.</p>",
            bodyText: "Not a real email.",
        },
        select: { id: true },
    });
    ids.templateId = template.id;

    const campaign = await prisma.campaign.create({
        data: {
            organizationId: organization.id,
            createdById: user.id,
            name: `Worker test ${label}`,
            subjectLine: "Synthetic delivery test",
            status: campaignStatus,
            startedAt: campaignStatus === "RUNNING" ? new Date() : null,
            mailboxId: mailbox.id,
            emailTemplateId: template.id,
        },
        select: { id: true },
    });
    ids.campaignIds.push(campaign.id);

    const createdRecipients = [];
    for (const [index, seed] of recipients.entries()) {
        const contact = await prisma.contact.create({
            data: {
                organizationId: organization.id,
                email: seed.email,
                name: `Synthetic recipient ${index + 1}`,
                status: seed.contactStatus ?? "ACTIVE",
                marketingConsentAt: seed.consent === false ? null : new Date(),
                consentSource: seed.consent === false ? null : "worker-integration-test",
            },
            select: { id: true },
        });
        ids.contactIds.push(contact.id);

        const recipient = await prisma.campaignRecipient.create({
            data: {
                campaignId: campaign.id,
                contactId: contact.id,
                status: seed.status ?? "QUEUED",
                attemptCount: seed.attemptCount ?? 0,
                lastErrorCode: seed.lastErrorCode ?? null,
            },
            select: { id: true },
        });
        if (seed.historicalFailure) {
            await prisma.campaignDeliveryAttempt.create({
                data: {
                    campaignId: campaign.id,
                    recipientId: recipient.id,
                    attemptNumber: 1,
                    status: "FAILED",
                    errorCode: seed.lastErrorCode ?? "TRANSIENT",
                    providerMessage: "Synthetic prior failure.",
                },
            });
        }
        await prisma.campaignOutbox.create({
            data: {
                campaignId: campaign.id,
                recipientId: recipient.id,
                idempotencyKey: `recipient-${recipient.id}`,
                type: "SEND_RECIPIENT",
                status: seed.status === "FAILED" ? "PUBLISHED" : "PENDING",
                publishedAt: seed.status === "FAILED" ? new Date() : null,
            },
        });
        createdRecipients.push(recipient.id);
    }

    return {
        organizationId: organization.id,
        campaignId: campaign.id,
        recipientIds: createdRecipients,
    };
}

async function readRecipient(recipientId: string) {
    return prisma.campaignRecipient.findUnique({
        where: { id: recipientId },
        include: { deliveryAttempts: { orderBy: { attemptNumber: "asc" } } },
    });
}

type RecipientSnapshot = NonNullable<Awaited<ReturnType<typeof readRecipient>>>;

async function waitForRecipient(
    recipientId: string,
    matches: (recipient: RecipientSnapshot) => boolean,
    description: string,
): Promise<RecipientSnapshot> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
        const recipient = await readRecipient(recipientId);
        if (recipient && matches(recipient)) return recipient;
        await sleep(50);
    }
    throw new Error(`Timed out waiting for ${description}.`);
}

async function waitForJobState(
    queue: Queue<CampaignJob>,
    jobId: string,
    expectedState: string,
) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
        const job = await queue.getJob(jobId);
        if (job && await job.getState() === expectedState) return job;
        await sleep(50);
    }
    throw new Error(`Timed out waiting for campaign job state ${expectedState}.`);
}

async function outboxForRecipient(recipientId: string) {
    const outbox = await prisma.campaignOutbox.findUnique({ where: { recipientId } });
    assert.ok(outbox);
    return outbox;
}

async function jobIdForRecipient(recipientId: string): Promise<string> {
    const outbox = await outboxForRecipient(recipientId);
    return campaignQueueJobId({
        id: outbox.id,
        type: outbox.type,
        recipientId: outbox.recipientId,
        idempotencyKey: outbox.idempotencyKey,
    });
}

async function assertScheduledRetry(
    queue: Queue<CampaignJob>,
    recipientId: string,
    delayMs: number,
    errorCode: string,
    providerResponseCode: string | null,
): Promise<void> {
    const recipient = await waitForRecipient(
        recipientId,
        (value) => value.attemptCount === 1 && value.status === "RETRYING",
        "first retryable delivery attempt",
    );
    const attempt = recipient.deliveryAttempts[0];
    assert.equal(attempt.attemptNumber, 1);
    assert.equal(attempt.status, "RETRYING");
    assert.equal(attempt.errorCode, errorCode);
    assert.equal(attempt.providerResponseCode, providerResponseCode);
    assert.equal(recipient.lastErrorCode, errorCode);

    const outbox = await outboxForRecipient(recipientId);
    assert.equal(outbox.lastErrorCode, "DELIVERY_RETRY");
    assert.ok(Math.abs(outbox.availableAt.getTime() - Date.now() - delayMs) < 10_000);
    const jobId = await jobIdForRecipient(recipientId);
    await waitForJobState(queue, jobId, "delayed");
}

async function cleanupFixtures(): Promise<void> {
    for (const fixture of fixtures) {
        if (fixture.campaignIds.length) {
            await prisma.campaign.deleteMany({ where: { id: { in: fixture.campaignIds } } });
        }
        if (fixture.mailboxId) {
            await prisma.mailbox.deleteMany({ where: { id: fixture.mailboxId } });
        }
        if (fixture.contactIds.length) {
            await prisma.contact.deleteMany({ where: { id: { in: fixture.contactIds } } });
        }
        if (fixture.templateId) {
            await prisma.emailTemplate.deleteMany({ where: { id: fixture.templateId } });
        }
        if (fixture.userId) {
            await prisma.notification.deleteMany({ where: { userId: fixture.userId } });
        }
        if (fixture.organizationId) {
            await prisma.organization.deleteMany({ where: { id: fixture.organizationId } });
        }
        if (fixture.userId) {
            await prisma.user.deleteMany({ where: { id: fixture.userId } });
        }
    }
}

test("campaign retry worker integration uses isolated PostgreSQL, BullMQ, and mock SMTP", async (t) => {
    const connection = createCampaignQueueConnection();
    const queue = new Queue<CampaignJob>(CAMPAIGN_QUEUE_NAME, { connection });
    let worker: Awaited<ReturnType<typeof startCampaignWorker>> | undefined;

    try {
        await queue.waitUntilReady();
        worker = await startCampaignWorker("separate");

        await t.test("SUCCESS persists one attempt and does not schedule a retry", async () => {
            const fixture = await createFixture("success", [{ email: "success@example.invalid" }]);
            const recipientId = fixture.recipientIds[0];
            const recipient = await waitForRecipient(
                recipientId,
                (value) => value.status === "SENT" && value.attemptCount === 1,
                "successful delivery",
            );
            assert.equal(recipient.lastErrorCode, null);
            assert.deepEqual(recipient.deliveryAttempts.map((attempt) => [attempt.attemptNumber, attempt.status]), [[1, "SENT"]]);
            const outbox = await outboxForRecipient(recipientId);
            assert.notEqual(outbox.lastErrorCode, "DELIVERY_RETRY");
            await waitForJobState(queue, await jobIdForRecipient(recipientId), "completed");
            const campaign = await prisma.campaign.findUnique({ where: { id: fixture.campaignId } });
            assert.equal(campaign?.status, "COMPLETED");
        });

        await t.test("TEMPORARY_FAILURE schedules the configured retry and enforces the maximum", async () => {
            const fixture = await createFixture("temporary", [{
                email: "temporary@mock-temporary.invalid",
            }]);
            const recipientId = fixture.recipientIds[0];
            await assertScheduledRetry(
                queue,
                recipientId,
                CAMPAIGN_RETRY_DELAYS_MS[0],
                "TRANSIENT",
                null,
            );

            const jobId = await jobIdForRecipient(recipientId);
            for (let attempt = 2; attempt <= MAX_CAMPAIGN_RECIPIENT_ATTEMPTS; attempt += 1) {
                const job = await queue.getJob(jobId);
                assert.ok(job);
                await job.changeDelay(0);
                await waitForRecipient(
                    recipientId,
                    (value) => value.attemptCount === attempt &&
                        value.status === (attempt === MAX_CAMPAIGN_RECIPIENT_ATTEMPTS ? "FAILED" : "RETRYING"),
                    `delivery attempt ${attempt}`,
                );
                if (attempt < MAX_CAMPAIGN_RECIPIENT_ATTEMPTS) {
                    await waitForJobState(queue, jobId, "delayed");
                }
            }

            const exhausted = await readRecipient(recipientId);
            assert.ok(exhausted);
            assert.equal(exhausted.status, "FAILED");
            assert.equal(exhausted.attemptCount, MAX_CAMPAIGN_RECIPIENT_ATTEMPTS);
            assert.deepEqual(
                exhausted.deliveryAttempts.map((attempt) => attempt.attemptNumber),
                Array.from({ length: MAX_CAMPAIGN_RECIPIENT_ATTEMPTS }, (_, index) => index + 1),
            );
            await waitForJobState(queue, jobId, "failed");
        });

        await t.test("RATE_LIMIT persists SMTP 452 and schedules the rate-limit delay", async () => {
            const fixture = await createFixture("rate-limit", [{
                email: "throttled@mock-rate-limit.invalid",
            }]);
            const recipientId = fixture.recipientIds[0];
            await assertScheduledRetry(
                queue,
                recipientId,
                CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS,
                "RATE_LIMIT",
                "452",
            );
        });

        await t.test("PERMANENT_FAILURE is final and never enters the retry queue", async () => {
            const fixture = await createFixture("permanent", [{
                email: "rejected@mock-fail.invalid",
            }]);
            const recipientId = fixture.recipientIds[0];
            const recipient = await waitForRecipient(
                recipientId,
                (value) => value.status === "FAILED" && value.attemptCount === 1,
                "permanent recipient failure",
            );
            assert.equal(recipient.lastErrorCode, "PERMANENT_RECIPIENT");
            assert.equal(recipient.deliveryAttempts.length, 1);
            assert.equal(recipient.deliveryAttempts[0].errorCode, "PERMANENT_RECIPIENT");
            assert.equal(recipient.deliveryAttempts[0].providerResponseCode, "550");
            const outbox = await outboxForRecipient(recipientId);
            assert.notEqual(outbox.lastErrorCode, "DELIVERY_RETRY");
            await waitForJobState(queue, await jobIdForRecipient(recipientId), "completed");
        });

        await t.test("individual manual retry enforces eligibility and prevents duplicate requests", async () => {
            const fixture = await createFixture("manual-individual", [{
                email: "individual@example.invalid",
                status: "FAILED",
                attemptCount: 1,
                lastErrorCode: "TRANSIENT",
                historicalFailure: true,
            }, {
                email: "permanent-manual@example.invalid",
                status: "FAILED",
                attemptCount: 1,
                lastErrorCode: "PERMANENT_RECIPIENT",
                historicalFailure: true,
            }], "FAILED");
            const [eligibleId, permanentId] = fixture.recipientIds;

            await assert.rejects(
                CampaignDetailsService.retryRecipient(fixture.organizationId, fixture.campaignId, permanentId),
                /No failed recipients are eligible for retry/,
            );
            assert.equal((await CampaignDetailsService.retryRecipient(
                fixture.organizationId,
                fixture.campaignId,
                eligibleId,
            )).retried, 1);
            await assert.rejects(
                CampaignDetailsService.retryRecipient(fixture.organizationId, fixture.campaignId, eligibleId),
                /No failed recipients are eligible for retry/,
            );

            const outbox = await outboxForRecipient(eligibleId);
            assert.equal(outbox.idempotencyKey, `recipient-${eligibleId}-retry-2`);
            const recipient = await waitForRecipient(
                eligibleId,
                (value) => value.status === "SENT" && value.attemptCount === 2,
                "individual manual retry delivery",
            );
            assert.deepEqual(recipient.deliveryAttempts.map((attempt) => [attempt.attemptNumber, attempt.status]), [
                [1, "FAILED"],
                [2, "SENT"],
            ]);
            await waitForJobState(queue, await jobIdForRecipient(eligibleId), "completed");
            const ineligible = await readRecipient(permanentId);
            assert.equal(ineligible?.status, "FAILED");
            assert.equal(ineligible?.attemptCount, 1);
            assert.equal(ineligible?.deliveryAttempts.length, 1);
        });

        await t.test("bulk manual retry requeues only eligible recipients once", async () => {
            const fixture = await createFixture("manual-bulk", [{
                email: "bulk-one@example.invalid",
                status: "FAILED",
                attemptCount: 1,
                lastErrorCode: "TRANSIENT",
                historicalFailure: true,
            }, {
                email: "bulk-two@example.invalid",
                status: "FAILED",
                attemptCount: 1,
                lastErrorCode: "RATE_LIMIT",
                historicalFailure: true,
            }, {
                email: "bulk-permanent@example.invalid",
                status: "FAILED",
                attemptCount: 1,
                lastErrorCode: "PERMANENT_RECIPIENT",
                historicalFailure: true,
            }, {
                email: "bulk-no-consent@example.invalid",
                status: "FAILED",
                attemptCount: 1,
                lastErrorCode: "TRANSIENT",
                consent: false,
                historicalFailure: true,
            }], "FAILED");
            const [firstId, secondId, permanentId, noConsentId] = fixture.recipientIds;

            assert.equal((await CampaignDetailsService.retryFailed(
                fixture.organizationId,
                fixture.campaignId,
            )).retried, 2);
            await assert.rejects(
                CampaignDetailsService.retryFailed(fixture.organizationId, fixture.campaignId),
                /No failed recipients are eligible for retry/,
            );

            for (const recipientId of [firstId, secondId]) {
                const recipient = await waitForRecipient(
                    recipientId,
                    (value) => value.status === "SENT" && value.attemptCount === 2,
                    "bulk manual retry delivery",
                );
                assert.deepEqual(recipient.deliveryAttempts.map((attempt) => attempt.attemptNumber), [1, 2]);
                await waitForJobState(queue, await jobIdForRecipient(recipientId), "completed");
            }
            for (const recipientId of [permanentId, noConsentId]) {
                const recipient = await readRecipient(recipientId);
                assert.equal(recipient?.status, "FAILED");
                assert.equal(recipient?.attemptCount, 1);
                assert.equal(recipient?.deliveryAttempts.length, 1);
            }
        });

        await t.test("worker restart preserves a pending delayed job without duplication", async () => {
            const fixture = await createFixture("recovery", [{
                email: "recovery@mock-temporary.invalid",
            }]);
            const recipientId = fixture.recipientIds[0];
            await assertScheduledRetry(
                queue,
                recipientId,
                CAMPAIGN_RETRY_DELAYS_MS[0],
                "TRANSIENT",
                null,
            );
            const jobId = await jobIdForRecipient(recipientId);
            const outboxBeforeRestart = await outboxForRecipient(recipientId);
            const jobBeforeRestart = await queue.getJob(jobId);
            assert.ok(jobBeforeRestart);
            const delayedAtBeforeRestart = jobBeforeRestart.delay;
            const delayedCountBeforeRestart = (await queue.getJobCounts("delayed")).delayed;

            await worker?.close();
            worker = undefined;
            assert.equal(await jobBeforeRestart.getState(), "delayed");

            worker = await startCampaignWorker("separate");
            const jobAfterRestart = await waitForJobState(queue, jobId, "delayed");
            await sleep(500);
            const outboxAfterRestart = await outboxForRecipient(recipientId);
            const recipientAfterRestart = await readRecipient(recipientId);
            assert.equal(jobAfterRestart.delay, delayedAtBeforeRestart);
            assert.equal((await queue.getJobCounts("delayed")).delayed, delayedCountBeforeRestart);
            assert.equal(outboxAfterRestart.availableAt.getTime(), outboxBeforeRestart.availableAt.getTime());
            assert.equal(recipientAfterRestart?.attemptCount, 1);
            assert.equal(recipientAfterRestart?.deliveryAttempts.length, 1);
        });
    } finally {
        await worker?.close();
        await queue.obliterate({ force: true }).catch(() => undefined);
        await queue.close();
        if (connection.status !== "end") await connection.quit().catch(() => connection.disconnect());
        await cleanupFixtures();
        await prisma.$disconnect();
    }
});
