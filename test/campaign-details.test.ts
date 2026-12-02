import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/app/errorHelpers/AppError";
import { signCursor } from "../src/app/lib/signedCursor";
import {
    createRetryFailedCampaignService,
    createCampaignRecipientPage,
    campaignBounceReason,
    isManualRetryEligible,
    mapCampaignRecipientStatus,
    parseCampaignRecipientCursor,
    shouldShowNoBounceReported,
    summarizeCampaignTrackingAnalytics,
    toPublicCampaignRecipient,
    type CampaignRetryDatabase,
    type CampaignRetryTransaction,
} from "../src/app/module/mailHub/campaignDetails.service";
import { campaignRecipientsQuerySchema } from "../src/app/module/mailHub/mailMarketing.validation";
import { MAX_CAMPAIGN_RECIPIENT_ATTEMPTS } from "../src/app/module/mailHub/mailMarketing.limits";
import { campaignDeliveryCapabilities } from "../src/app/module/mailHub/mailMarketing.service";

const orgA = "00000000-0000-4000-8000-000000000001";
const orgB = "00000000-0000-4000-8000-000000000002";
const campaignA = "00000000-0000-4000-8000-000000000003";
const campaignB = "00000000-0000-4000-8000-000000000004";
const signingKey = "campaign-recipient-cursor-test-key-at-least-32-bytes";

test("campaign recipient status mapping matches the four public delivery groups", () => {
    for (const internal of ["PENDING", "QUEUED", "PROCESSING", "RETRYING"]) {
        assert.equal(mapCampaignRecipientStatus(internal, null), "queued");
    }
    for (const internal of ["SENT", "OPENED", "CLICKED", "REPLIED"]) {
        assert.equal(mapCampaignRecipientStatus(internal, null), "submitted");
    }
    for (const internal of ["FAILED", "BOUNCED"]) {
        assert.equal(mapCampaignRecipientStatus(internal, null), "failed");
    }
    assert.equal(mapCampaignRecipientStatus("UNSUBSCRIBED", "SUPPRESSED"), "skipped");
    assert.equal(mapCampaignRecipientStatus("CANCELED", "CAMPAIGN_CANCELED"), "canceled");
});

test("recipient query validates status filters and caps pagination at 100", () => {
    assert.deepEqual(campaignRecipientsQuerySchema.parse({ status: "failed", limit: "100" }), {
        status: "failed",
        limit: 100,
    });
    assert.deepEqual(campaignRecipientsQuerySchema.parse({ status: "bounced" }), {
        status: "bounced",
        limit: 50,
    });
    assert.equal(campaignRecipientsQuerySchema.safeParse({ limit: "101" }).success, false);
});

test("recipient cursors are signed and scoped to organization, campaign, and filter", () => {
    const cursor = signCursor({
        version: 1,
        organizationId: orgA,
        campaignId: campaignA,
        filter: "failed",
        lastId: "00000000-0000-4000-8000-000000000005",
    }, signingKey);
    assert.equal(parseCampaignRecipientCursor(cursor, orgA, campaignA, "failed", signingKey).lastId,
        "00000000-0000-4000-8000-000000000005");
    assert.throws(() => parseCampaignRecipientCursor(cursor, orgB, campaignA, "failed", signingKey), AppError);
    assert.throws(() => parseCampaignRecipientCursor(cursor, orgA, campaignA, "queued", signingKey), AppError);
    assert.throws(() => parseCampaignRecipientCursor(`${cursor.slice(0, -1)}x`, orgA, campaignA, "failed", signingKey), AppError);
    const bouncedCursor = signCursor({
        version: 1,
        organizationId: orgA,
        campaignId: campaignA,
        filter: "bounced",
        lastId: "00000000-0000-4000-8000-000000000005",
    }, signingKey);
    assert.equal(parseCampaignRecipientCursor(bouncedCursor, orgA, campaignA, "bounced", signingKey).filter, "bounced");
    assert.throws(() => parseCampaignRecipientCursor(bouncedCursor, orgA, campaignA, "failed", signingKey), AppError);
});

test("recipient pagination returns a signed next cursor only when another row exists", () => {
    const context = {
        version: 1 as const,
        organizationId: orgA,
        campaignId: campaignA,
        filter: "queued" as const,
    };
    const records = [
        { id: "00000000-0000-4000-8000-000000000005" },
        { id: "00000000-0000-4000-8000-000000000006" },
        { id: "00000000-0000-4000-8000-000000000007" },
    ];
    const firstPage = createCampaignRecipientPage(records, 2, context, signingKey);
    assert.deepEqual(firstPage.items, records.slice(0, 2));
    assert.ok(firstPage.nextCursor);
    assert.equal(
        parseCampaignRecipientCursor(firstPage.nextCursor, orgA, campaignA, "queued", signingKey).lastId,
        records[1].id,
    );
    assert.equal(createCampaignRecipientPage(records.slice(0, 2), 2, context, signingKey).nextCursor, null);
});

test("public recipient projection includes no tokens, credentials, or raw provider response", () => {
    const result = toPublicCampaignRecipient({
        id: "recipient-id",
        status: "SENT",
        deliveryStatus: "SMTP_ACCEPTED",
        deliveryStatusAt: new Date("2026-11-14T00:00:00.000Z"),
        attemptCount: 2,
        lastErrorCode: null,
        sentAt: new Date("2026-11-14T00:00:00.000Z"),
        openedAt: new Date("2026-11-14T00:05:00.000Z"),
        providerMessageId: "accepted-message-id",
        contact: { email: "person@example.invalid" },
        deliveryEvents: [{
            type: "SMTP_ACCEPTED",
            sourceVerified: true,
            bounceClass: null,
            occurredAt: new Date("2026-11-14T00:00:00.000Z"),
        }],
        deliveryAttempts: [{
            attemptNumber: 2,
            status: "FAILED",
            errorCode: "DELIVERY_FAILED",
            providerResponseCode: null,
            providerMessage: "Delivery attempt failed.",
            createdAt: new Date("2026-11-14T00:00:00.000Z"),
        }],
    }, new Date("2026-11-14T01:00:00.000Z"));
    assert.deepEqual(Object.keys(result).sort(), [
        "attemptCount",
        "deliveryAttempts",
        "deliveryStatus",
        "deliveryStatusAt",
        "eligibleForManualRetry",
        "email",
        "id",
        "lastErrorCode",
        "latestDeliveryEvent",
        "nextRetryAt",
        "openedAt",
        "providerMessageId",
        "sentAt",
        "status",
    ]);
    assert.equal(result.status, "submitted");
    assert.equal(result.deliveryStatus, "SMTP_ACCEPTED");
    assert.equal(result.deliveryStatusAt, "2026-11-14T00:00:00.000Z");
    assert.deepEqual(result.latestDeliveryEvent, {
        type: "SMTP_ACCEPTED",
        summary: "SMTP server accepted the message.",
        occurredAt: "2026-11-14T00:00:00.000Z",
    });
    assert.equal(result.openedAt, "2026-11-14T00:05:00.000Z");
    assert.deepEqual(result.deliveryAttempts, [{
        attemptNumber: 2,
        status: "FAILED",
        errorCode: "DELIVERY_FAILED",
        providerResponseCode: null,
        providerMessage: "Delivery attempt failed.",
        createdAt: "2026-11-14T00:00:00.000Z",
    }]);
    assert.equal(result.nextRetryAt, null);
    assert.equal(result.eligibleForManualRetry, false);
});

test("public recipient projection preserves null open timestamps and existing status", () => {
    const result = toPublicCampaignRecipient({
        id: "recipient-id",
        status: "SENT",
        deliveryStatus: "SMTP_ACCEPTED",
        deliveryStatusAt: null,
        attemptCount: 1,
        lastErrorCode: null,
        sentAt: new Date("2026-11-14T00:00:00.000Z"),
        openedAt: null,
        providerMessageId: "accepted-message-id",
        contact: { email: "person@example.invalid" },
    });
    assert.equal(result.openedAt, null);
    assert.equal(result.deliveryStatusAt, null);
    assert.equal(result.latestDeliveryEvent, null);
    assert.equal(result.status, "submitted");
    assert.equal("trackingTokenHash" in result, false);
});

test("bounce classification exposure follows the configured capability", () => {
    const result = toPublicCampaignRecipient({
        id: "recipient-id",
        status: "BOUNCED",
        deliveryStatus: "BOUNCED",
        deliveryStatusAt: new Date("2026-11-14T00:00:00.000Z"),
        attemptCount: 1,
        lastErrorCode: null,
        sentAt: new Date("2026-11-14T00:00:00.000Z"),
        openedAt: null,
        providerMessageId: "accepted-message-id",
        contact: { email: "person@example.invalid" },
        deliveryEvents: [{
            type: "BOUNCED",
            sourceVerified: true,
            bounceClass: "HARD",
            occurredAt: new Date("2026-11-14T00:00:00.000Z"),
        }],
    });

    assert.equal(
        result.latestDeliveryEvent?.summary,
        campaignDeliveryCapabilities.bounceClassification
            ? "Bounced (hard): Delivery rejected"
            : "Not available",
    );
});

test("bounce reasons map enhanced status and diagnostics to safe short labels", () => {
    assert.equal(campaignBounceReason({
        enhancedStatus: "5.0.0",
        diagnosticMessage: "550 5.1.1 The account does not exist.",
    }), "Address does not exist");
    assert.equal(campaignBounceReason({
        enhancedStatus: "5.1.2",
        diagnosticMessage: "550 No such domain.",
    }), "Domain not found");
    assert.equal(campaignBounceReason({
        enhancedStatus: "5.2.2",
        diagnosticMessage: "Mailbox full.",
    }), "Mailbox full");
    assert.equal(campaignBounceReason({
        enhancedStatus: "4.2.2",
        diagnosticMessage: "Mailbox full.",
    }), "Mailbox full");
    assert.equal(campaignBounceReason({
        enhancedStatus: "5.0.0",
        diagnosticMessage: "550 Generic server rejection with sensitive details.",
    }), "Delivery rejected");
});

test("no-bounce hint follows the configured threshold and excludes bounced or failed recipients", () => {
    const sentAt = new Date("2026-11-10T00:00:00.000Z");
    const recipient = {
        status: "SENT",
        deliveryStatus: "SMTP_ACCEPTED",
        sentAt,
        deliveryEvents: [{ type: "SMTP_ACCEPTED" as const, sourceVerified: true, bounceClass: null, occurredAt: sentAt }],
    };
    assert.equal(shouldShowNoBounceReported(recipient, new Date("2026-11-10T00:09:59.999Z"), 10), false);
    assert.equal(shouldShowNoBounceReported(recipient, new Date("2026-11-10T00:10:00.000Z"), 10), true);
    assert.equal(shouldShowNoBounceReported(recipient, new Date("2026-11-12T23:59:59.999Z"), 4_320), false);
    assert.equal(shouldShowNoBounceReported(recipient, new Date("2026-11-13T00:00:00.000Z"), 4_320), true);
    assert.equal(shouldShowNoBounceReported({
        ...recipient,
        deliveryEvents: [
            { type: "BOUNCED", sourceVerified: true, bounceClass: "HARD", occurredAt: new Date() },
            ...recipient.deliveryEvents,
        ],
    }, new Date("2026-11-14T00:00:00.000Z")), false);
    assert.equal(shouldShowNoBounceReported({
        ...recipient,
        deliveryStatus: "BOUNCED",
    }, new Date("2026-11-14T00:00:00.000Z")), false);
    assert.equal(shouldShowNoBounceReported({
        ...recipient,
        status: "FAILED",
    }, new Date("2026-11-14T00:00:00.000Z")), false);
    assert.equal(shouldShowNoBounceReported({
        ...recipient,
        deliveryEvents: [
            { type: "FAILED", sourceVerified: true, bounceClass: null, occurredAt: new Date() },
            ...recipient.deliveryEvents,
        ],
    }, new Date("2026-11-14T00:00:00.000Z")), false);
});

test("tracking totals retain the separate count of events from hard-bounced recipients", () => {
    assert.deepEqual(summarizeCampaignTrackingAnalytics([
        {
            type: "OPEN",
            total: 3n,
            uniqueRecipients: 2n,
            suspectedBotEvents: 1n,
            eventsFromBouncedRecipients: 2n,
        },
        {
            type: "CLICK",
            total: 1n,
            uniqueRecipients: 1n,
            suspectedBotEvents: 0n,
            eventsFromBouncedRecipients: 1n,
        },
    ]), {
        opens: { total: 3, unique: 2, suspectedBot: 1 },
        clicks: { total: 1, unique: 1, suspectedBot: 0 },
        eventsFromBouncedRecipients: 3,
    });
});

test("accepted recipient hint is emitted only when bounce classification is enabled", () => {
    const sentAt = new Date("2026-11-10T00:00:00.000Z");
    const result = toPublicCampaignRecipient({
        id: "accepted-recipient",
        status: "SENT",
        deliveryStatus: "SMTP_ACCEPTED",
        deliveryStatusAt: sentAt,
        attemptCount: 1,
        lastErrorCode: null,
        sentAt,
        openedAt: null,
        providerMessageId: "provider-id",
        contact: { email: "person@example.invalid" },
        deliveryEvents: [{
            type: "SMTP_ACCEPTED",
            sourceVerified: true,
            bounceClass: null,
            occurredAt: sentAt,
        }],
    }, new Date("2026-11-13T00:00:00.000Z"));

    assert.equal(
        result.latestDeliveryEvent?.summary,
        campaignDeliveryCapabilities.bounceClassification
            ? "No bounce reported"
            : "SMTP server accepted the message.",
    );
});

test("manual retry eligibility includes only failed retryable recipients under the attempt limit", () => {
    const eligible: Parameters<typeof isManualRetryEligible>[0] = {
        campaignStatus: "RUNNING",
        recipientStatus: "FAILED",
        attemptCount: 3,
        lastErrorCode: "TRANSIENT",
        contactStatus: "ACTIVE",
        marketingConsentAt: new Date(),
        suppressed: false,
    };
    assert.equal(isManualRetryEligible(eligible), true);
    const ineligibleCases: Array<Partial<typeof eligible>> = [
        { recipientStatus: "SENT" },
        { recipientStatus: "RETRYING" },
        { recipientStatus: "BOUNCED" },
        { lastErrorCode: "PERMANENT_RECIPIENT" },
        { attemptCount: MAX_CAMPAIGN_RECIPIENT_ATTEMPTS },
        { contactStatus: "UNSUBSCRIBED" },
        { marketingConsentAt: null },
        { suppressed: true },
        { campaignStatus: "CANCELED" },
    ];
    for (const change of ineligibleCases) {
        assert.equal(isManualRetryEligible({ ...eligible, ...change }), false);
    }
});

interface FakeRecipient {
    id: string;
    organizationId: string;
    campaignId: string;
    status: string;
    attemptCount: number;
    active: boolean;
    consent: boolean;
    suppressed: boolean;
    lastErrorCode: string | null;
}

function fakeRetryDatabase() {
    const campaigns = [
        { id: campaignA, organizationId: orgA, status: "FAILED", createdById: "00000000-0000-4000-8000-000000000010" },
        { id: campaignB, organizationId: orgB, status: "FAILED", createdById: "00000000-0000-4000-8000-000000000011" },
    ];
    const recipients: FakeRecipient[] = [
        { id: "retry-ok", organizationId: orgA, campaignId: campaignA, status: "FAILED", attemptCount: 3, active: true, consent: true, suppressed: false, lastErrorCode: "TRANSIENT" },
        { id: "sent-recipient", organizationId: orgA, campaignId: campaignA, status: "SENT", attemptCount: 1, active: true, consent: true, suppressed: false, lastErrorCode: null },
        { id: "bounced", organizationId: orgA, campaignId: campaignA, status: "BOUNCED", attemptCount: 1, active: true, consent: true, suppressed: false, lastErrorCode: "PERMANENT_RECIPIENT" },
        { id: "no-consent", organizationId: orgA, campaignId: campaignA, status: "FAILED", attemptCount: 1, active: true, consent: false, suppressed: false, lastErrorCode: "TRANSIENT" },
        { id: "suppressed", organizationId: orgA, campaignId: campaignA, status: "FAILED", attemptCount: 1, active: true, consent: true, suppressed: true, lastErrorCode: "RATE_LIMIT" },
        { id: "max-attempts", organizationId: orgA, campaignId: campaignA, status: "FAILED", attemptCount: 4, active: true, consent: true, suppressed: false, lastErrorCode: "TRANSIENT" },
        { id: "permanent", organizationId: orgA, campaignId: campaignA, status: "FAILED", attemptCount: 1, active: true, consent: true, suppressed: false, lastErrorCode: "PERMANENT_RECIPIENT" },
        { id: "other-org", organizationId: orgB, campaignId: campaignB, status: "FAILED", attemptCount: 1, active: true, consent: true, suppressed: false, lastErrorCode: "TRANSIENT" },
    ];
    const outboxes = new Map<string, { idempotencyKey: string; status: string }>(
        recipients.map(({ id }) => [id, { idempotencyKey: `recipient-${id}`, status: "PUBLISHED" }]),
    );
    const transaction: CampaignRetryTransaction = {
        async findCampaign(organizationId, campaignId) {
            return campaigns.find((campaign) => campaign.organizationId === organizationId && campaign.id === campaignId) ?? null;
        },
        async findRetryableRecipients(organizationId, campaignId, maxAttempts, recipientId) {
            return recipients
                .filter((recipient) =>
                    recipient.organizationId === organizationId &&
                    recipient.campaignId === campaignId &&
                    (!recipientId || recipient.id === recipientId) &&
                    recipient.status === "FAILED" &&
                    recipient.attemptCount < maxAttempts &&
                    recipient.active && recipient.consent && !recipient.suppressed &&
                    (recipient.lastErrorCode === "TRANSIENT" || recipient.lastErrorCode === "RATE_LIMIT"))
                .map(({ id, attemptCount }) => ({ id, attemptCount }));
        },
        async claimRecipient(organizationId, campaignId, candidate, maxAttempts) {
            const recipient = recipients.find((item) =>
                item.organizationId === organizationId &&
                item.campaignId === campaignId &&
                item.id === candidate.id &&
                item.status === "FAILED" &&
                item.attemptCount === candidate.attemptCount &&
                item.attemptCount < maxAttempts &&
                item.active && item.consent && !item.suppressed &&
                (item.lastErrorCode === "TRANSIENT" || item.lastErrorCode === "RATE_LIMIT"));
            if (!recipient) return false;
            recipient.status = "QUEUED";
            return true;
        },
        async resetOutbox(organizationId, campaignId, recipientId, nextAttempt) {
            const recipient = recipients.find((item) =>
                item.organizationId === organizationId &&
                item.campaignId === campaignId &&
                item.id === recipientId);
            const outbox = outboxes.get(recipientId);
            if (!recipient || !outbox) throw new Error("Missing outbox");
            outbox.idempotencyKey = `recipient-${recipientId}-retry-${nextAttempt}`;
            outbox.status = "PENDING";
        },
        async resumeCampaign(organizationId, campaignId) {
            const campaign = campaigns.find((item) => item.organizationId === organizationId && item.id === campaignId);
            if (!campaign || campaign.status === "CANCELED") return false;
            campaign.status = "RUNNING";
            return true;
        },
    };
    const database: CampaignRetryDatabase = {
        async transaction(_organizationId, _campaignId, operation) {
            return operation(transaction);
        },
    };
    return { campaigns, recipients, outboxes, database };
}

test("retry only requeues failed, consented, unsuppressed recipients and is idempotent", async () => {
    const state = fakeRetryDatabase();
    const retry = createRetryFailedCampaignService(state.database);
    assert.deepEqual(await retry(orgA, campaignA), {
        retried: 1,
        createdById: "00000000-0000-4000-8000-000000000010",
    });
    assert.equal(state.recipients.find(({ id }) => id === "retry-ok")?.status, "QUEUED");
    assert.equal(state.recipients.find(({ id }) => id === "sent-recipient")?.status, "SENT");
    assert.equal(state.outboxes.get("retry-ok")?.idempotencyKey, "recipient-retry-ok-retry-4");
    assert.equal(state.outboxes.get("retry-ok")?.status, "PENDING");
    assert.equal(state.recipients.find(({ id }) => id === "bounced")?.status, "BOUNCED");
    assert.equal(state.recipients.find(({ id }) => id === "no-consent")?.status, "FAILED");
    assert.equal(state.recipients.find(({ id }) => id === "suppressed")?.status, "FAILED");
    await assert.rejects(retry(orgA, campaignA), /No failed recipients are eligible for retry/);
    await assert.rejects(retry(orgA, campaignB), (error: unknown) =>
        error instanceof AppError && error.statusCode === 404);
});

test("retry rejects canceled campaigns and does not retry bounced recipients", async () => {
    const state = fakeRetryDatabase();
    state.campaigns[0].status = "CANCELED";
    await assert.rejects(createRetryFailedCampaignService(state.database)(orgA, campaignA), /Canceled campaigns cannot be retried/);

    const fresh = fakeRetryDatabase();
    fresh.recipients.forEach((recipient) => {
        if (recipient.campaignId === campaignA) recipient.status = "BOUNCED";
    });
    await assert.rejects(createRetryFailedCampaignService(fresh.database)(orgA, campaignA), /No failed recipients are eligible for retry/);
});

test("individual retry queues only the requested eligible recipient once", async () => {
    const state = fakeRetryDatabase();
    const retry = createRetryFailedCampaignService(state.database);

    assert.equal((await retry(orgA, campaignA, "retry-ok")).retried, 1);
    assert.equal(state.recipients.find(({ id }) => id === "retry-ok")?.status, "QUEUED");
    await assert.rejects(retry(orgA, campaignA, "retry-ok"), /No failed recipients are eligible for retry/);
    await assert.rejects(retry(orgA, campaignA, "permanent"), /No failed recipients are eligible for retry/);
    await assert.rejects(retry(orgA, campaignA, "sent-recipient"), /No failed recipients are eligible for retry/);
});
