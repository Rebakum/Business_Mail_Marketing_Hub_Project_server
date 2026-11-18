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
    recipientStatus: string | null;
    recipientStartedAt: Date | null;
}

export interface CampaignDispatchRecoveryJob {
    getState(): Promise<string>;
    remove(): Promise<void>;
}

export interface CampaignDispatchRecoveryStore {
    findDueCampaigns(now: Date): Promise<CampaignDispatchRecoveryCampaign[]>;
    findOutboxes(campaignId: string, now: Date): Promise<CampaignDispatchRecoveryOutbox[]>;
    createDispatchOutbox(
        campaign: CampaignDispatchRecoveryCampaign,
        now: Date,
    ): Promise<CampaignDispatchRecoveryOutbox>;
    requeueOutbox(outboxId: string, availableAt: Date): Promise<boolean>;
}

export interface CampaignDispatchRecoveryQueue {
    getJob(jobId: string): Promise<CampaignDispatchRecoveryJob | null | undefined>;
}

export function campaignQueueJobId(outbox: Pick<CampaignDispatchRecoveryOutbox, "id" | "type" | "recipientId">): string {
    return outbox.type === "SEND_RECIPIENT" && outbox.recipientId
        ? `recipient-${outbox.recipientId}`
        : `dispatch-${outbox.id}`;
}

export function isCampaignDispatchDue(
    campaign: Pick<CampaignDispatchRecoveryCampaign, "status" | "scheduledAt">,
    now: Date,
): boolean {
    return ["QUEUED", "SCHEDULED"].includes(campaign.status) &&
        (!campaign.scheduledAt || campaign.scheduledAt.getTime() <= now.getTime());
}

function isRecoverableOutbox(outbox: CampaignDispatchRecoveryOutbox, now: Date): boolean {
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

export async function recoverMissingCampaignJobs(
    store: CampaignDispatchRecoveryStore,
    queue: CampaignDispatchRecoveryQueue,
    now = new Date(),
): Promise<number> {
    const campaigns = await store.findDueCampaigns(now);
    let recoveredCount = 0;

    for (const campaign of campaigns) {
        if (!isCampaignDispatchDue(campaign, now)) continue;

        let outboxes = await store.findOutboxes(campaign.id, now);
        if (!outboxes.some(({ type }) => type === "DISPATCH_CAMPAIGN")) {
            outboxes = [...outboxes, await store.createDispatchOutbox(campaign, now)];
        }

        for (const outbox of outboxes) {
            if (!isRecoverableOutbox(outbox, now)) continue;

            const job = await queue.getJob(campaignQueueJobId(outbox));
            if (job) {
                const state = await job.getState();
                if (LIVE_QUEUE_JOB_STATES.has(state)) continue;
                await job.remove();
            }

            if (await store.requeueOutbox(outbox.id, now)) recoveredCount += 1;
        }
    }

    return recoveredCount;
}
