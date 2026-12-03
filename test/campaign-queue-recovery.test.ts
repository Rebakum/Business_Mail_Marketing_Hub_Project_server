import assert from "node:assert/strict";
import { test } from "node:test";
import {
    campaignQueueCandidateJobIds,
    campaignQueueJobId,
    isCampaignDispatchDue,
    recoverMissingCampaignJobs,
    type CampaignDispatchRecoveryCampaign,
    type CampaignDispatchRecoveryOutbox,
    type CampaignDispatchRecoveryStore,
} from "../src/app/module/mailHub/campaignQueueRecovery";

const now = new Date("2026-11-17T20:00:00.000Z");
const queuedCampaign: CampaignDispatchRecoveryCampaign = {
    id: "campaign-1",
    organizationId: "organization-1",
    status: "QUEUED",
    scheduledAt: null,
};
const runningCampaign: CampaignDispatchRecoveryCampaign = {
    ...queuedCampaign,
    status: "RUNNING",
};

function dispatchOutbox(id = "outbox-1"): CampaignDispatchRecoveryOutbox {
    return {
        id,
        type: "DISPATCH_CAMPAIGN",
        status: "PUBLISHED",
        recipientId: null,
        recipientStatus: null,
        recipientStartedAt: null,
    };
}

function createStore(
    campaigns: CampaignDispatchRecoveryCampaign[],
    outboxes: CampaignDispatchRecoveryOutbox[],
) {
    const requeued: Array<{ id: string; availableAt: Date }> = [];
    const created: CampaignDispatchRecoveryOutbox[] = [];
    const quarantined: Array<{ outboxId: string; recipientId: string; attemptNumber: number }> = [];
    const store: CampaignDispatchRecoveryStore = {
        async findDueCampaigns() {
            return campaigns;
        },
        async findOutboxes(campaignId) {
            return outboxes.filter((outbox) => outbox.id.startsWith(campaignId) || campaigns.length === 1);
        },
        async createDispatchOutbox(campaign, availableAt) {
            const outbox = {
                id: `${campaign.id}-dispatch`,
                type: "DISPATCH_CAMPAIGN",
                status: "PENDING",
                recipientId: null,
                recipientStatus: null,
                recipientStartedAt: null,
            };
            created.push(outbox);
            assert.equal(availableAt.getTime(), now.getTime());
            return outbox;
        },
        async requeueOutbox(id, availableAt) {
            requeued.push({ id, availableAt });
            return true;
        },
        async quarantineSubmissionAttempt(outboxId, recipientId, attemptNumber) {
            quarantined.push({ outboxId, recipientId, attemptNumber });
        },
    };
    return { store, requeued, created, quarantined };
}

test("recovery resets a due outbox when its BullMQ job is missing", async () => {
    const { store, requeued } = createStore([queuedCampaign], [dispatchOutbox()]);
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob(jobId) {
            assert.equal(jobId, "dispatch-outbox-1");
            return null;
        },
    }, now);

    assert.equal(recovered, 1);
    assert.equal(requeued.length, 1);
    assert.equal(requeued[0].id, "outbox-1");
    assert.equal(requeued[0].availableAt.getTime(), now.getTime());
});

test("recovery creates a dispatch job for a past-due Dhaka schedule", async () => {
    const scheduledCampaign = {
        ...queuedCampaign,
        status: "SCHEDULED",
        scheduledAt: new Date("2026-11-18T01:50:00+06:00"),
    };
    assert.equal(isCampaignDispatchDue(scheduledCampaign, now), true);

    const { store, requeued, created } = createStore([scheduledCampaign], []);
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob(jobId) {
            assert.equal(jobId, "dispatch-campaign-1-dispatch");
            return null;
        },
    }, now);

    assert.equal(recovered, 1);
    assert.equal(created.length, 1);
    assert.equal(requeued[0].id, "campaign-1-dispatch");
});

test("recovery leaves live jobs alone and preserves recipient idempotency", async () => {
    const recipientOutbox: CampaignDispatchRecoveryOutbox = {
        id: "recipient-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "recipient-1",
        recipientStatus: "QUEUED",
        recipientStartedAt: null,
    };
    const { store, requeued } = createStore([queuedCampaign], [dispatchOutbox(), recipientOutbox]);
    const jobIds: string[] = [];
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob(jobId) {
            jobIds.push(jobId);
            return { async getState() { return "delayed"; }, async remove() {} };
        },
    }, now);

    assert.equal(recovered, 0);
    assert.deepEqual(requeued, []);
    assert.deepEqual(jobIds, ["dispatch-outbox-1", "recipient-recipient-1"]);
    assert.equal(campaignQueueJobId(recipientOutbox), "recipient-recipient-1");
    assert.equal(campaignQueueJobId({ ...recipientOutbox, id: "replacement-outbox" }), "recipient-recipient-1");
    assert.doesNotMatch(campaignQueueJobId(dispatchOutbox()), /:/);
});

test("recovery republishes a pending retry for a RUNNING campaign without redispatching it", async () => {
    const retryOutbox: CampaignDispatchRecoveryOutbox = {
        id: "retry-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "recipient-retry",
        idempotencyKey: "recipient-recipient-retry-retry-2",
        recipientStatus: "RETRYING",
        recipientStartedAt: null,
    };
    const { store, requeued, created } = createStore(
        [runningCampaign],
        [dispatchOutbox("running-dispatch"), retryOutbox],
    );
    const lookedUp: string[] = [];
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob(jobId) {
            lookedUp.push(jobId);
            return null;
        },
    }, now);

    assert.equal(recovered, 1);
    assert.deepEqual(lookedUp, [
        "recipient-recipient-retry-retry-2",
        "recipient-recipient-retry",
    ]);
    assert.deepEqual(requeued.map(({ id }) => id), ["retry-outbox"]);
    assert.deepEqual(created, []);
});

test("recovery preserves a future known-failure retry schedule when its job is missing", async () => {
    const retryAt = new Date(now.getTime() + 60_000);
    const retryOutbox: CampaignDispatchRecoveryOutbox = {
        id: "future-retry-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "future-retry-recipient",
        availableAt: retryAt,
        recipientStatus: "RETRYING",
        recipientStartedAt: null,
    };
    const { store, requeued } = createStore([runningCampaign], [retryOutbox]);
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob() {
            return null;
        },
    }, now);

    assert.equal(recovered, 0);
    assert.deepEqual(requeued, []);
});

test("recovery requeues stale PROCESSING recipients but leaves recent claims alone", async () => {
    const staleOutbox: CampaignDispatchRecoveryOutbox = {
        id: "stale-recipient-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "stale-recipient",
        recipientStatus: "PROCESSING",
        recipientStartedAt: new Date(now.getTime() - 6 * 60_000),
    };
    const { store, requeued } = createStore([runningCampaign], [staleOutbox]);
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob() {
            return null;
        },
    }, now);

    assert.equal(recovered, 1);
    assert.deepEqual(requeued.map(({ id }) => id), ["stale-recipient-outbox"]);

    const recent = { ...staleOutbox, recipientStartedAt: new Date(now.getTime() - 1_000) };
    const recentState = createStore([runningCampaign], [recent]);
    assert.equal(await recoverMissingCampaignJobs(recentState.store, {
        async getJob() {
            return null;
        },
    }, now), 0);
    assert.deepEqual(recentState.requeued, []);
});

test("recovery quarantines stale SUBMITTING attempts when no outcome journal remains", async () => {
    const staleOutbox: CampaignDispatchRecoveryOutbox = {
        id: "uncertain-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "uncertain-recipient",
        recipientAttemptCount: 2,
        recipientAttemptStatus: "SUBMITTING",
        recipientStatus: "PROCESSING",
        recipientStartedAt: new Date(now.getTime() - 6 * 60_000),
    };
    const { store, requeued, quarantined } = createStore([runningCampaign], [staleOutbox]);
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob() {
            return null;
        },
    }, now);

    assert.equal(recovered, 0);
    assert.deepEqual(requeued, []);
    assert.deepEqual(quarantined, [{
        outboxId: "uncertain-outbox",
        recipientId: "uncertain-recipient",
        attemptNumber: 2,
    }]);
});

test("recovery never republishes an UNKNOWN attempt after job loss", async () => {
    const unknownOutbox: CampaignDispatchRecoveryOutbox = {
        id: "unknown-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "unknown-recipient",
        recipientAttemptCount: 3,
        recipientAttemptStatus: "UNKNOWN",
        recipientStatus: "FAILED",
        recipientStartedAt: null,
    };
    const { store, requeued, quarantined } = createStore([runningCampaign], [unknownOutbox]);
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob() {
            return null;
        },
    }, now);

    assert.equal(recovered, 0);
    assert.deepEqual(requeued, []);
    assert.deepEqual(quarantined, [{
        outboxId: "unknown-outbox",
        recipientId: "unknown-recipient",
        attemptNumber: 3,
    }]);
});

test("recovery retries a journaled job for database finalization without removing its data", async () => {
    const submittingOutbox: CampaignDispatchRecoveryOutbox = {
        id: "journaled-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "journaled-recipient",
        recipientAttemptCount: 1,
        recipientAttemptStatus: "SUBMITTING",
        recipientStatus: "PROCESSING",
        recipientStartedAt: new Date(now.getTime() - 6 * 60_000),
    };
    const { store, requeued, quarantined } = createStore([runningCampaign], [submittingOutbox]);
    const calls: string[] = [];
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob() {
            return {
                data: { submissionJournal: { attemptNumber: 1, outcome: "accepted" } },
                async getState() { return "failed"; },
                async retry(state) { calls.push(`retry:${state}`); },
                async remove() { calls.push("remove"); },
            };
        },
    }, now);

    assert.equal(recovered, 1);
    assert.deepEqual(calls, ["retry:failed"]);
    assert.deepEqual(requeued, []);
    assert.deepEqual(quarantined, []);
});

test("recovery preserves a journal-bearing stalled job while BullMQ returns it to waiting", async () => {
    const submittingOutbox: CampaignDispatchRecoveryOutbox = {
        id: "stalled-journal-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "stalled-journal-recipient",
        recipientAttemptCount: 1,
        recipientAttemptStatus: "SUBMITTING",
        recipientStatus: "PROCESSING",
        recipientStartedAt: new Date(now.getTime() - 6 * 60_000),
    };
    const { store, requeued, quarantined } = createStore([runningCampaign], [submittingOutbox]);
    const calls: string[] = [];
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob() {
            return {
                data: { submissionJournal: { attemptNumber: 1, outcome: "accepted" } },
                async getState() { return "waiting"; },
                async retry() { calls.push("retry"); },
                async remove() { calls.push("remove"); },
            };
        },
    }, now);

    assert.equal(recovered, 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(requeued, []);
    assert.deepEqual(quarantined, []);
});

test("recovery never requeues a recipient already sent", async () => {
    const sentOutbox: CampaignDispatchRecoveryOutbox = {
        id: "sent-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "sent-recipient",
        recipientStatus: "SENT",
        recipientStartedAt: null,
    };
    const { store, requeued } = createStore([queuedCampaign], [dispatchOutbox(), sentOutbox]);
    let queueLookups = 0;
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob() {
            queueLookups += 1;
            return { async getState() { return "active"; }, async remove() {} };
        },
    }, now);

    assert.equal(recovered, 0);
    assert.equal(queueLookups, 1);
    assert.deepEqual(requeued, []);
});

test("recovery ignores future scheduled campaigns", async () => {
    const futureCampaign = {
        ...queuedCampaign,
        status: "SCHEDULED",
        scheduledAt: new Date("2026-11-17T20:01:00.000Z"),
    };
    const { store, requeued } = createStore([futureCampaign], []);
    let queueLookups = 0;
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob() {
            queueLookups += 1;
            return null;
        },
    }, now);

    assert.equal(recovered, 0);
    assert.equal(queueLookups, 0);
    assert.deepEqual(requeued, []);
});

test("retry job ids are stable per attempt and differ across explicit retries", () => {
    const recipient = {
        id: "outbox-1",
        type: "SEND_RECIPIENT",
        recipientId: "recipient-1",
    };
    assert.equal(
        campaignQueueJobId({ ...recipient, idempotencyKey: "recipient-recipient-1-retry-2" }),
        "recipient-recipient-1-retry-2",
    );
    assert.equal(
        campaignQueueJobId({ ...recipient, idempotencyKey: "recipient-recipient-1-retry-2" }),
        "recipient-recipient-1-retry-2",
    );
    assert.equal(
        campaignQueueJobId({ ...recipient, idempotencyKey: "recipient-recipient-1-retry-3" }),
        "recipient-recipient-1-retry-3",
    );
});

test("recovery candidate ids include the stable retry id and legacy recipient id", () => {
    assert.deepEqual(campaignQueueCandidateJobIds({
        id: "outbox-1",
        type: "SEND_RECIPIENT",
        recipientId: "recipient-1",
        idempotencyKey: "recipient-recipient-1-retry-2",
    }), [
        "recipient-recipient-1-retry-2",
        "recipient-recipient-1",
    ]);
    assert.deepEqual(campaignQueueCandidateJobIds({
        id: "outbox-1",
        type: "SEND_RECIPIENT",
        recipientId: "recipient-1",
    }), ["recipient-recipient-1"]);
});

test("a retained completed job does not block a new retry id", async () => {
    const recipientOutbox: CampaignDispatchRecoveryOutbox = {
        id: "recipient-outbox",
        type: "SEND_RECIPIENT",
        status: "PUBLISHED",
        recipientId: "recipient-1",
        idempotencyKey: "recipient-recipient-1-retry-2",
        recipientStatus: "QUEUED",
        recipientStartedAt: null,
    };
    const { store, requeued } = createStore([queuedCampaign], [recipientOutbox]);
    let oldJobChecks = 0;
    const recovered = await recoverMissingCampaignJobs(store, {
        async getJob(jobId) {
            if (jobId === "recipient-recipient-1-retry-2") {
                return null;
            }
            if (jobId === "recipient-recipient-1") oldJobChecks += 1;
            return { async getState() { return "completed"; }, async remove() {} };
        },
    }, now);

    assert.equal(recovered, 2);
    assert.equal(oldJobChecks >= 1, true);
    assert.equal(requeued.length >= 1, true);
});
