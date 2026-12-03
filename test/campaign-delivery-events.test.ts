import assert from "node:assert/strict";
import { test } from "node:test";
import { Prisma } from "../prisma/generated/prisma/client";
import { campaignSmtpEventDedupeKey } from "../src/app/module/mailHub/mailMarketing.queue";
import {
    campaignDeliveryEventSummary,
    classifyCampaignBounce,
    recordCampaignDeliveryEvent,
    shouldProjectCampaignDeliveryEvent,
} from "../src/app/module/mailHub/campaignDeliveryEvents.service";

const organizationA = "00000000-0000-4000-8000-000000000001";
const organizationB = "00000000-0000-4000-8000-000000000002";
const campaignId = "00000000-0000-4000-8000-000000000003";
const recipientId = "00000000-0000-4000-8000-000000000004";

function fakeDeliveryTransaction(options: {
    deliveryStatusAt?: Date | null;
    suppressionReason?: string | null;
    historicalMessageId?: string;
    organizationId?: string;
    campaignId?: string;
    recipientId?: string;
    events?: Array<Record<string, unknown>>;
} = {}) {
    const scopedOrganizationId = options.organizationId ?? organizationA;
    const scopedCampaignId = options.campaignId ?? campaignId;
    const scopedRecipientId = options.recipientId ?? recipientId;
    const events = options.events ?? [];
    if (options.historicalMessageId && !options.events) {
        events.push({
            organizationId: scopedOrganizationId,
            campaignId: scopedCampaignId,
            recipientId: scopedRecipientId,
            source: "SMTP",
            sourceKey: "campaign-smtp",
            dedupeKey: "accepted-message",
            type: "SMTP_ACCEPTED",
            sourceVerified: true,
            messageId: options.historicalMessageId,
            providerMessageId: options.historicalMessageId,
        });
    }
    const state = {
        organizationId: scopedOrganizationId,
        campaignId: scopedCampaignId,
        recipientId: scopedRecipientId,
        deliveryStatus: "UNKNOWN",
        deliveryStatusAt: options.deliveryStatusAt ?? null,
        contactStatus: "ACTIVE",
        suppressionReason: options.suppressionReason ?? null,
        events,
    };
    const recipient = {
        id: scopedRecipientId,
        campaignId: scopedCampaignId,
        deliveryStatusAt: state.deliveryStatusAt,
        providerMessageId: "message-id@example.invalid",
        contact: {
            id: "00000000-0000-4000-8000-000000000005",
            email: "person@example.invalid",
            status: state.contactStatus,
        },
    };
    const transaction = {
        campaignRecipient: {
            findFirst: async (args: unknown) => {
                const where = (args as {
                    where: { id: string; campaignId?: string; campaign: { organizationId: string } };
                }).where;
                return where.id === state.recipientId &&
                    (!where.campaignId || where.campaignId === state.campaignId) &&
                    where.campaign.organizationId === state.organizationId
                    ? { ...recipient, deliveryStatusAt: state.deliveryStatusAt }
                    : null;
            },
            findMany: async (args: unknown) => {
                const where = (args as {
                    where: {
                        providerMessageId: string;
                        campaignId?: string;
                        campaign: { organizationId: string };
                    };
                }).where;
                return where.providerMessageId === recipient.providerMessageId &&
                    (!where.campaignId || where.campaignId === state.campaignId) &&
                    where.campaign.organizationId === state.organizationId
                    ? [{ ...recipient, deliveryStatusAt: state.deliveryStatusAt }]
                    : [];
            },
            updateMany: async (args: unknown) => {
                const update = args as {
                    where: { id: string; campaignId: string; campaign: { organizationId: string } };
                    data: { deliveryStatus: string; deliveryStatusAt: Date };
                };
                if (
                    update.where.id !== state.recipientId ||
                    update.where.campaignId !== state.campaignId ||
                    update.where.campaign.organizationId !== state.organizationId ||
                    state.deliveryStatusAt && update.data.deliveryStatusAt <= state.deliveryStatusAt
                ) return { count: 0 };
                state.deliveryStatus = update.data.deliveryStatus;
                state.deliveryStatusAt = update.data.deliveryStatusAt;
                return { count: 1 };
            },
        },
        campaignDeliveryEvent: {
            findMany: async (args: unknown) => {
                const where = (args as {
                    where: {
                        organizationId: string;
                        campaignId?: string;
                        source: string;
                        sourceVerified: boolean;
                        type: string;
                        OR: Array<{ messageId?: string; providerMessageId?: string }>;
                    };
                }).where;
                const hasMessageId = (row: Record<string, unknown>) =>
                    where.OR.some((condition) =>
                        condition.messageId === row.messageId ||
                        condition.providerMessageId === row.providerMessageId);
                return state.events
                    .filter((row) =>
                        row.organizationId === where.organizationId &&
                        (!where.campaignId || row.campaignId === where.campaignId) &&
                        row.source === where.source &&
                        row.sourceVerified === where.sourceVerified &&
                        row.type === where.type &&
                        hasMessageId(row))
                    .slice(0, 2)
                    .map((row) => ({ recipientId: row.recipientId, campaignId: row.campaignId }));
            },
            createMany: async (args: unknown) => {
                const rows = (args as { data: Array<Record<string, unknown>> }).data;
                const row = rows[0];
                const duplicate = state.events.some((event) =>
                    event.organizationId === row.organizationId &&
                    event.sourceKey === row.sourceKey &&
                    event.dedupeKey === row.dedupeKey);
                if (duplicate) return { count: 0 };
                state.events.push(row);
                return { count: 1 };
            },
        },
        suppression: {
            upsert: async (args: unknown) => {
                const upsert = args as {
                    create: { reason: string };
                };
                if (!state.suppressionReason) state.suppressionReason = upsert.create.reason;
                return { reason: state.suppressionReason };
            },
        },
        contact: {
            updateMany: async () => {
                if (state.contactStatus === "ACTIVE") state.contactStatus = "SUPPRESSED";
                return { count: 1 };
            },
        },
    } as unknown as Prisma.TransactionClient;
    return { transaction, state };
}

test("bounce classification requires specific evidence instead of treating all 5xx responses as hard", () => {
    assert.equal(classifyCampaignBounce({
        smtpCode: "550",
        enhancedStatus: "5.1.1",
    }), "HARD");
    assert.equal(classifyCampaignBounce({
        smtpCode: "550",
        enhancedStatus: "5.2.2",
    }), "SOFT");
    assert.equal(classifyCampaignBounce({
        smtpCode: "451",
        enhancedStatus: "4.2.0",
    }), "SOFT");
    assert.equal(classifyCampaignBounce({
        smtpCode: "550",
        enhancedStatus: "5.7.1",
    }), "UNKNOWN");
    assert.equal(classifyCampaignBounce({ smtpCode: "550" }), "UNKNOWN");
});

test("duplicate events are idempotent and cross-tenant correlation is rejected", async () => {
    const { transaction, state } = fakeDeliveryTransaction();
    const scope = {
        organizationId: organizationA,
        sourceKey: "test-provider",
        campaignId,
        recipientId,
    };
    const input = {
        source: "WEBHOOK" as const,
        type: "DELIVERED" as const,
        sourceVerified: true,
        dedupeKey: "provider-event-1",
        providerEventId: "event-id-1",
        occurredAt: new Date("2026-11-28T12:00:00.000Z"),
    };
    const now = new Date("2026-11-28T12:01:00.000Z");

    assert.deepEqual(await recordCampaignDeliveryEvent(transaction, scope, input, now), {
        recorded: true,
        projected: true,
    });
    assert.deepEqual(await recordCampaignDeliveryEvent(transaction, scope, {
        ...input,
        dedupeKey: "different-transport-key",
    }, now), {
        recorded: false,
        projected: false,
    });
    assert.equal(state.events.length, 1);
    assert.equal(state.deliveryStatus, "DELIVERED");

    assert.deepEqual(await recordCampaignDeliveryEvent(transaction, {
        ...scope,
        organizationId: organizationB,
    }, {
        ...input,
        dedupeKey: "cross-tenant-event",
    }, now), {
        recorded: false,
        projected: false,
    });
    assert.equal(state.events.length, 1);
});

test("event timestamps beyond the allowed future skew are rejected", async () => {
    const { transaction, state } = fakeDeliveryTransaction();
    const now = new Date("2026-11-28T12:00:00.000Z");
    await assert.rejects(recordCampaignDeliveryEvent(transaction, {
        organizationId: organizationA,
        sourceKey: "test-provider",
        campaignId,
        recipientId,
    }, {
        source: "WEBHOOK",
        type: "DELIVERED",
        sourceVerified: true,
        dedupeKey: "future-event",
        occurredAt: new Date(now.getTime() + 6 * 60 * 1000),
    }, now), /timestamp is invalid/);
    assert.equal(state.events.length, 0);
});

test("older events are recorded without overwriting newer projections", async () => {
    const newerStatusAt = new Date("2026-11-28T12:02:00.000Z");
    const { transaction, state } = fakeDeliveryTransaction({ deliveryStatusAt: newerStatusAt });
    const result = await recordCampaignDeliveryEvent(transaction, {
        organizationId: organizationA,
        sourceKey: "test-provider",
        campaignId,
        recipientId,
    }, {
        source: "WEBHOOK",
        type: "BOUNCED",
        sourceVerified: true,
        dedupeKey: "delayed-bounce",
        enhancedStatus: "5.1.1",
        occurredAt: new Date("2026-11-28T12:01:00.000Z"),
    }, new Date("2026-11-28T12:03:00.000Z"));

    assert.deepEqual(result, { recorded: true, projected: false });
    assert.equal(state.deliveryStatusAt, newerStatusAt);
    assert.equal(state.deliveryStatus, "UNKNOWN");
    assert.equal(state.suppressionReason, null);
});

test("SMTP acceptance remains distinct from confirmed delivery", async () => {
    const { transaction, state } = fakeDeliveryTransaction();
    const acceptedAt = new Date("2026-11-28T12:00:00.000Z");
    const result = await recordCampaignDeliveryEvent(transaction, {
        organizationId: organizationA,
        sourceKey: "campaign-smtp",
        campaignId,
        recipientId,
    }, {
        source: "SMTP",
        type: "SMTP_ACCEPTED",
        sourceVerified: true,
        dedupeKey: "attempt-1-accepted",
        messageId: "message-id@example.invalid",
        occurredAt: acceptedAt,
    }, new Date("2026-11-28T12:01:00.000Z"));

    assert.deepEqual(result, { recorded: true, projected: true });
    assert.equal(state.deliveryStatus, "SMTP_ACCEPTED");
    assert.notEqual(state.deliveryStatus, "DELIVERED");
});

test("campaign SMTP event keys isolate campaigns, recipients, attempts, and outcomes", async () => {
    const sharedEvents: Array<Record<string, unknown>> = [];
    const cases = [
        {
            campaignId,
            recipientId,
            outcome: "accepted" as const,
            type: "SMTP_ACCEPTED" as const,
            sourceVerified: true,
        },
        {
            campaignId,
            recipientId: "00000000-0000-4000-8000-000000000006",
            outcome: "accepted" as const,
            type: "SMTP_ACCEPTED" as const,
            sourceVerified: true,
        },
        {
            campaignId: "00000000-0000-4000-8000-000000000007",
            recipientId: "00000000-0000-4000-8000-000000000008",
            outcome: "accepted" as const,
            type: "SMTP_ACCEPTED" as const,
            sourceVerified: true,
        },
        {
            campaignId: "00000000-0000-4000-8000-000000000009",
            recipientId: "00000000-0000-4000-8000-000000000010",
            outcome: "rejected" as const,
            type: "FAILED" as const,
            sourceVerified: true,
        },
        {
            campaignId: "00000000-0000-4000-8000-000000000011",
            recipientId: "00000000-0000-4000-8000-000000000012",
            outcome: "failed" as const,
            type: "UNKNOWN" as const,
            sourceVerified: false,
        },
    ];
    const transactions = cases.map((entry) => ({
        ...entry,
        ...fakeDeliveryTransaction({
            organizationId: organizationA,
            campaignId: entry.campaignId,
            recipientId: entry.recipientId,
            events: sharedEvents,
        }),
    }));
    const at = new Date("2026-11-28T12:00:00.000Z");

    for (const [index, entry] of transactions.entries()) {
        const dedupeKey = campaignSmtpEventDedupeKey(
            entry.campaignId,
            entry.recipientId,
            1,
            entry.outcome,
        );
        const input = {
            source: "SMTP" as const,
            type: entry.type,
            sourceVerified: entry.sourceVerified,
            dedupeKey,
            ...(entry.outcome === "rejected" ? { smtpCode: "550", retryable: false } : {}),
            occurredAt: new Date(at.getTime() + index * 1_000),
        };
        assert.deepEqual(await recordCampaignDeliveryEvent(entry.transaction, {
            organizationId: organizationA,
            sourceKey: "campaign-smtp",
            campaignId: entry.campaignId,
            recipientId: entry.recipientId,
        }, input, new Date(at.getTime() + 10_000)), {
            recorded: true,
            projected: entry.type === "UNKNOWN" ? false : true,
        });
        if (entry.type === "SMTP_ACCEPTED") {
            assert.equal(entry.state.deliveryStatus, "SMTP_ACCEPTED");
        }

        assert.deepEqual(await recordCampaignDeliveryEvent(entry.transaction, {
            organizationId: organizationA,
            sourceKey: "campaign-smtp",
            campaignId: entry.campaignId,
            recipientId: entry.recipientId,
        }, input, new Date(at.getTime() + 10_000)), {
            recorded: false,
            projected: false,
        });

        const retryKey = campaignSmtpEventDedupeKey(
            entry.campaignId,
            entry.recipientId,
            2,
            entry.outcome,
        );
        assert.notEqual(retryKey, dedupeKey);
        assert.deepEqual(await recordCampaignDeliveryEvent(entry.transaction, {
            organizationId: organizationA,
            sourceKey: "campaign-smtp",
            campaignId: entry.campaignId,
            recipientId: entry.recipientId,
        }, {
            ...input,
            dedupeKey: retryKey,
            occurredAt: new Date(at.getTime() + 20_000 + index * 1_000),
        }, new Date(at.getTime() + 30_000)), {
            recorded: true,
            projected: entry.type === "UNKNOWN" ? false : true,
        });
    }

    assert.equal(sharedEvents.length, cases.length * 2);
    for (const entry of transactions) {
        assert.equal(
            sharedEvents.filter((event) => event.recipientId === entry.recipientId).length,
            2,
        );
        if (entry.type === "SMTP_ACCEPTED") {
            assert.equal(entry.state.deliveryStatus, "SMTP_ACCEPTED");
        }
    }
});

test("delayed events correlate to original per-attempt Message-IDs after a later send", async () => {
    const originalMessageId = "original-message@example.invalid";
    const { transaction, state } = fakeDeliveryTransaction({
        historicalMessageId: originalMessageId,
    });
    const result = await recordCampaignDeliveryEvent(transaction, {
        organizationId: organizationA,
        sourceKey: "verified-provider",
        campaignId,
    }, {
        source: "DSN",
        type: "BOUNCED",
        sourceVerified: true,
        dedupeKey: "delayed-bounce",
        messageId: originalMessageId,
        enhancedStatus: "5.1.1",
        occurredAt: new Date("2026-11-28T12:00:00.000Z"),
    }, new Date("2026-11-28T12:01:00.000Z"));

    assert.deepEqual(result, { recorded: true, projected: true });
    assert.equal(state.deliveryStatus, "BOUNCED");
    assert.equal(state.events.length, 2);
});

test("only a verified, current hard bounce creates suppression and existing suppressions are preserved", async () => {
    const scope = {
        organizationId: organizationA,
        sourceKey: "test-provider",
        campaignId,
        recipientId,
    };
    const event = {
        source: "DSN" as const,
        type: "BOUNCED" as const,
        dedupeKey: "hard-bounce-1",
        enhancedStatus: "5.1.1",
        occurredAt: new Date("2026-11-28T12:00:00.000Z"),
    };
    const now = new Date("2026-11-28T12:01:00.000Z");
    const unverified = fakeDeliveryTransaction();
    assert.deepEqual(await recordCampaignDeliveryEvent(unverified.transaction, scope, {
        ...event,
        sourceVerified: false,
    }, now), { recorded: true, projected: false });
    assert.equal(unverified.state.suppressionReason, null);

    const verified = fakeDeliveryTransaction();
    assert.deepEqual(await recordCampaignDeliveryEvent(verified.transaction, scope, {
        ...event,
        sourceVerified: true,
    }, now), { recorded: true, projected: true });
    assert.equal(verified.state.suppressionReason, "BOUNCE");
    assert.equal(verified.state.contactStatus, "SUPPRESSED");
    assert.deepEqual(await recordCampaignDeliveryEvent(verified.transaction, scope, {
        ...event,
        sourceVerified: true,
    }, now), { recorded: false, projected: false });
    assert.equal(verified.state.events.length, 1);

    for (const reason of ["UNSUBSCRIBE", "COMPLAINT"]) {
        const existingSuppression = fakeDeliveryTransaction({ suppressionReason: reason });
        await recordCampaignDeliveryEvent(existingSuppression.transaction, scope, {
            ...event,
            dedupeKey: `preserve-${reason.toLowerCase()}`,
            sourceVerified: true,
        }, now);
        assert.equal(existingSuppression.state.suppressionReason, reason);
    }
});

test("only newer verified outcomes update the delivery projection", () => {
    const currentStatusAt = new Date("2026-11-28T12:00:00.000Z");
    const eventTime = new Date("2026-11-28T12:01:00.000Z");
    const base = {
        type: "BOUNCED" as const,
        sourceVerified: true,
        retryable: false,
        occurredAt: eventTime,
        currentStatusAt,
    };

    assert.equal(shouldProjectCampaignDeliveryEvent(base), true);
    assert.equal(shouldProjectCampaignDeliveryEvent({
        ...base,
        sourceVerified: false,
    }), false);
    assert.equal(shouldProjectCampaignDeliveryEvent({
        ...base,
        type: "UNKNOWN",
    }), false);
    assert.equal(shouldProjectCampaignDeliveryEvent({
        ...base,
        type: "FAILED",
        retryable: true,
    }), false);
    assert.equal(shouldProjectCampaignDeliveryEvent({
        ...base,
        type: "BOUNCED",
        retryable: true,
    }), false);
    assert.equal(shouldProjectCampaignDeliveryEvent({
        ...base,
        occurredAt: new Date("2026-11-28T11:59:00.000Z"),
    }), false);
    assert.equal(shouldProjectCampaignDeliveryEvent({
        ...base,
        occurredAt: currentStatusAt,
    }), false);
    assert.equal(shouldProjectCampaignDeliveryEvent({
        ...base,
        currentStatusAt: null,
    }), true);
});

test("unverified event summaries never expose provider-supplied diagnostic content", () => {
    assert.equal(campaignDeliveryEventSummary({
        type: "BOUNCED",
        sourceVerified: false,
        bounceClass: "HARD",
    }), "Unverified delivery event; status was not changed.");
    assert.equal(campaignDeliveryEventSummary({
        type: "BOUNCED",
        sourceVerified: true,
        bounceClass: "HARD",
    }), "Permanent recipient rejection.");
});

test("correlated DSN delivery projects without claiming source verification or origin authentication", async () => {
    const { transaction, state } = fakeDeliveryTransaction();
    const result = await recordCampaignDeliveryEvent(transaction, {
        organizationId: organizationA,
        sourceKey: "dsn:mailbox-1",
        campaignId,
        recipientId,
    }, {
        source: "DSN",
        type: "DSN_REPORTED_DELIVERED",
        sourceVerified: false,
        correlationVerified: true,
        originAuthenticated: false,
        dedupeKey: "dsn-delivered-1",
        messageId: "message-id@example.invalid",
        providerMessageId: "message-id@example.invalid",
        occurredAt: new Date("2026-11-28T12:02:00.000Z"),
    }, new Date("2026-11-28T12:03:00.000Z"));

    assert.deepEqual(result, { recorded: true, projected: true });
    assert.equal(state.deliveryStatus, "DSN_REPORTED_DELIVERED");
    assert.equal(state.events[0].sourceVerified, false);
    assert.equal(state.events[0].correlationVerified, true);
    assert.equal(state.events[0].originAuthenticated, false);
});

test("DSN and provider delivery types reject insufficient or unsupported evidence", async () => {
    const { transaction, state } = fakeDeliveryTransaction();
    const scope = {
        organizationId: organizationA,
        sourceKey: "dsn:mailbox-1",
        campaignId,
        recipientId,
    };
    const positiveDsn = {
        source: "DSN" as const,
        type: "DSN_REPORTED_DELIVERED" as const,
        sourceVerified: false,
        correlationVerified: true,
        originAuthenticated: false,
        dedupeKey: "dsn-delivered-2",
        occurredAt: new Date("2026-11-28T12:02:00.000Z"),
    };

    await assert.rejects(recordCampaignDeliveryEvent(transaction, scope, {
        ...positiveDsn,
        correlationVerified: false,
    }), /correlation evidence/);
    await assert.rejects(recordCampaignDeliveryEvent(transaction, scope, {
        ...positiveDsn,
        source: "WEBHOOK",
    }), /correlation evidence/);
    await assert.rejects(recordCampaignDeliveryEvent(transaction, scope, {
        ...positiveDsn,
        type: "PROVIDER_VERIFIED_DELIVERED",
        source: "PROVIDER_API",
        sourceVerified: true,
        correlationVerified: true,
        originAuthenticated: true,
    }), /unsupported without an authenticated provider integration/);
    assert.equal(state.events.length, 0);
});

test("delayed DSN evidence may project DELAYED without triggering bounce suppression", async () => {
    const { transaction, state } = fakeDeliveryTransaction();
    const result = await recordCampaignDeliveryEvent(transaction, {
        organizationId: organizationA,
        sourceKey: "dsn:mailbox-1",
        campaignId,
        recipientId,
    }, {
        source: "DSN",
        type: "DELAYED",
        sourceVerified: false,
        correlationVerified: true,
        originAuthenticated: false,
        dedupeKey: "dsn-delayed-1",
        occurredAt: new Date("2026-11-28T12:02:00.000Z"),
    }, new Date("2026-11-28T12:03:00.000Z"));

    assert.deepEqual(result, { recorded: true, projected: true });
    assert.equal(state.deliveryStatus, "DELAYED");
    assert.equal(state.suppressionReason, null);
    assert.equal(state.contactStatus, "ACTIVE");
});
