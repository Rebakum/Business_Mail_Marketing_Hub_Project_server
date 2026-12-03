const LIVE_QUEUE_JOB_STATES = new Set([
    "active",
    "delayed",
    "paused",
    "waiting",
    "waiting-children",
]);
const RECOVERABLE_RECIPIENT_STATUSES = new Set(["PENDING", "QUEUED", "RETRYING"]);
const STALE_PROCESSING_MS = 5 * 60_000;

export interface CampaignDispatchRecoveryCampaign {
    id: string;
    organizationId: string;
    status: string;
    scheduledAt: Date | null;
}

export interface CampaignDispatchRecoveryOutbox {
    id: string;
    type: string;
    status: string;
    recipientId: string | null;
    availableAt?: Date;
    idempotencyKey?: string;
    recipientAttemptCount?: number;
    recipientAttemptStatus?: string | null;
    recipientStatus: string | null;
    recipientStartedAt: Date | null;
}

export interface CampaignDispatchRecoveryJournal {
    attemptNumber: number;
    outcome: string;
}

export interface CampaignDispatchRecoveryJob {
    data?: { submissionJournal?: CampaignDispatchRecoveryJournal | null };
    getState(): Promise<string>;
    remove(): Promise<void>;
    retry?(state: "failed" | "completed"): Promise<void>;
}

export interface CampaignDispatchRecoveryStore {
    findDueCampaigns(now: Date): Promise<CampaignDispatchRecoveryCampaign[]>;
    findOutboxes(campaignId: string, now: Date): Promise<CampaignDispatchRecoveryOutbox[]>;
    createDispatchOutbox(
        campaign: CampaignDispatchRecoveryCampaign,
        now: Date,
    ): Promise<CampaignDispatchRecoveryOutbox>;
    requeueOutbox(outboxId: string, availableAt: Date): Promise<boolean>;
    quarantineSubmissionAttempt(
        outboxId: string,
        recipientId: string,
        attemptNumber: number,
    ): Promise<void>;
}

export interface CampaignDispatchRecoveryQueue {
    getJob(jobId: string): Promise<CampaignDispatchRecoveryJob | null | undefined>;
}

export function campaignQueueJobId(
    outbox: Pick<CampaignDispatchRecoveryOutbox, "id" | "type" | "recipientId" | "idempotencyKey">,
): string {
    if (outbox.type !== "SEND_RECIPIENT" || !outbox.recipientId) {
        return `dispatch-${outbox.id}`;
    }
    const retryMatch = outbox.idempotencyKey?.match(/retry-(\d+)$/);
    return retryMatch
        ? `recipient-${outbox.recipientId}-retry-${retryMatch[1]}`
        : `recipient-${outbox.recipientId}`;
}

export function campaignQueueCandidateJobIds(
    outbox: Pick<CampaignDispatchRecoveryOutbox, "id" | "type" | "recipientId" | "idempotencyKey">,
): string[] {
    const current = campaignQueueJobId(outbox);
    if (outbox.type !== "SEND_RECIPIENT" || !outbox.recipientId) return [current];
    const legacy = `recipient-${outbox.recipientId}`;
    return current === legacy ? [legacy] : [current, legacy];
}

export function isCampaignDispatchDue(
    campaign: Pick<CampaignDispatchRecoveryCampaign, "status" | "scheduledAt">,
    now: Date,
): boolean {
    return ["QUEUED", "SCHEDULED"].includes(campaign.status) &&
        (!campaign.scheduledAt || campaign.scheduledAt.getTime() <= now.getTime());
}

function isCampaignRecoveryEligible(
    campaign: Pick<CampaignDispatchRecoveryCampaign, "status" | "scheduledAt">,
    now: Date,
): boolean {
    return campaign.status === "RUNNING" || isCampaignDispatchDue(campaign, now);
}

function isRecoverableOutbox(outbox: CampaignDispatchRecoveryOutbox, now: Date): boolean {
    if (outbox.availableAt && outbox.availableAt.getTime() > now.getTime()) return false;
    if (outbox.status === "PROCESSING") return false;
    if (outbox.type === "DISPATCH_CAMPAIGN") return true;
    if (outbox.type !== "SEND_RECIPIENT") return false;
    if (outbox.recipientStatus && RECOVERABLE_RECIPIENT_STATUSES.has(outbox.recipientStatus)) {
        return true;
    }
    return outbox.recipientStatus === "PROCESSING" &&
        outbox.recipientStartedAt !== null &&
        outbox.recipientStartedAt.getTime() < now.getTime() - STALE_PROCESSING_MS;
}

function hasUnresolvedSubmission(outbox: CampaignDispatchRecoveryOutbox): boolean {
    return outbox.type === "SEND_RECIPIENT" &&
        (outbox.recipientAttemptStatus === "SUBMITTING" ||
            outbox.recipientAttemptStatus === "UNKNOWN");
}

function hasMatchingSubmissionJournal(
    outbox: CampaignDispatchRecoveryOutbox,
    job: CampaignDispatchRecoveryJob,
): boolean {
    const journal = job.data?.submissionJournal;
    return Boolean(
        journal &&
        journal.attemptNumber === outbox.recipientAttemptCount &&
        ["accepted", "rejected", "unknown"].includes(journal.outcome),
    );
}

export async function recoverMissingCampaignJobs(
    store: CampaignDispatchRecoveryStore,
    queue: CampaignDispatchRecoveryQueue,
    now = new Date(),
): Promise<number> {
    const campaigns = await store.findDueCampaigns(now);
    let recoveredCount = 0;

    for (const campaign of campaigns) {
        if (!isCampaignRecoveryEligible(campaign, now)) continue;
        const dispatchDue = isCampaignDispatchDue(campaign, now);

        let outboxes = await store.findOutboxes(campaign.id, now);
        if (dispatchDue && !outboxes.some(({ type }) => type === "DISPATCH_CAMPAIGN")) {
            outboxes = [...outboxes, await store.createDispatchOutbox(campaign, now)];
        }

        for (const outbox of outboxes) {
            if (!dispatchDue && outbox.type === "DISPATCH_CAMPAIGN") continue;
            const unresolvedSubmission = hasUnresolvedSubmission(outbox) &&
                (outbox.recipientStatus !== "PROCESSING" ||
                    (outbox.recipientStartedAt !== null &&
                        outbox.recipientStartedAt.getTime() < now.getTime() - STALE_PROCESSING_MS));
            if (!unresolvedSubmission && !isRecoverableOutbox(outbox, now)) continue;

            let liveJob = false;
            let journalReplayed = false;
            for (const jobId of campaignQueueCandidateJobIds(outbox)) {
                const job = await queue.getJob(jobId);
                if (!job) continue;
                const state = await job.getState();
                if (LIVE_QUEUE_JOB_STATES.has(state)) {
                    liveJob = true;
                    break;
                }
                if (
                    unresolvedSubmission &&
                    hasMatchingSubmissionJournal(outbox, job) &&
                    (state === "failed" || state === "completed") &&
                    job.retry
                ) {
                    await job.retry(state);
                    liveJob = true;
                    journalReplayed = true;
                    recoveredCount += 1;
                    break;
                }
                await job.remove();
            }
            if (liveJob) continue;
            if (journalReplayed) continue;

            if (unresolvedSubmission) {
                if (outbox.recipientId && outbox.recipientAttemptCount) {
                    await store.quarantineSubmissionAttempt(
                        outbox.id,
                        outbox.recipientId,
                        outbox.recipientAttemptCount,
                    );
                }
                continue;
            }

            if (await store.requeueOutbox(outbox.id, now)) recoveredCount += 1;
        }
    }

    return recoveredCount;
}
