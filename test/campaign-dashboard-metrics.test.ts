import assert from "node:assert/strict";
import { test } from "node:test";
import {
    activeWorkerCampaignsForOrganization,
    aggregateSyncedMailboxUnreadCounts,
    buildDashboardAttentionItems,
    buildCampaignDailyActivity,
    buildDailySendingHistory,
    campaignWorkerStatus,
    campaignAnalyticsCounts,
    campaignDashboardCounts,
    campaignDeliveryCountsByCampaign,
    campaignEngagementRates,
    campaignDeliveryStatusBreakdown,
    campaignDeliveryStatusCounts,
    dashboardDateWindow,
    hasMissingRecipientSnapshot,
} from "../src/app/module/mailHub/campaignMetrics";
import {
    campaignAnalyticsQuerySchema,
    campaignPerformanceQuerySchema,
} from "../src/app/module/mailHub/mailMarketing.validation";
import { campaignDeliveryCapabilities } from "../src/app/module/mailHub/mailMarketing.service";
import { envVars } from "../src/app/config/env";
import {
    campaignDeliveryEvidenceCountsQuery,
    campaignTrackingAnalyticsQuery,
    summarizeCampaignTrackingAnalytics,
} from "../src/app/module/mailHub/campaignTrackingAnalytics";

test("campaign metrics aggregate three campaigns by recipient status", () => {
    const grouped = campaignDeliveryCountsByCampaign([
        { campaignId: "queued", status: "PENDING", count: 1 },
        { campaignId: "queued", status: "QUEUED", count: 2 },
        { campaignId: "queued", status: "SENT", count: 1 },
        { campaignId: "queued", status: "FAILED", count: 1 },
        { campaignId: "submitted", status: "SENT", count: 3 },
        { campaignId: "failed", status: "BOUNCED", count: 2 },
        { campaignId: "failed", status: "FAILED", count: 1 },
    ]);

    assert.deepEqual(campaignDashboardCounts(grouped.get("queued") ?? {}), {
        recipients: 5,
        queued: 3,
        submitted: 1,
        failed: 1,
    });
    assert.deepEqual(campaignDashboardCounts(grouped.get("submitted") ?? {}), {
        recipients: 3,
        queued: 0,
        submitted: 3,
        failed: 0,
    });
    assert.deepEqual(campaignDashboardCounts(grouped.get("failed") ?? {}), {
        recipients: 3,
        queued: 0,
        submitted: 0,
        failed: 3,
    });
    assert.deepEqual(campaignDashboardCounts({}), {
        recipients: 0,
        queued: 0,
        submitted: 0,
        failed: 0,
    });
});

test("campaign analytics count accepted submissions including bounced recipients separately", () => {
    assert.deepEqual(campaignAnalyticsCounts(
        { DRAFT: 2, SCHEDULED: 1, RUNNING: 1, COMPLETED: 3, FAILED: 1, CANCELED: 1 },
        { PENDING: 1, RETRYING: 1, SENT: 2, OPENED: 1, BOUNCED: 2, FAILED: 3, CANCELED: 1 },
        5,
        4,
    ), {
        campaigns: {
            total: 9,
            draft: 2,
            scheduled: 1,
            running: 1,
            completed: 3,
            failed: 1,
            paused: 0,
            canceled: 1,
        },
        recipients: {
            total: 11,
            queued: 2,
            accepted: 5,
            bounced: 2,
            failed: 3,
            other: 1,
            retryAttempts: 4,
        },
    });
});

test("delivery analytics report all projection statuses independently", () => {
    const counts = campaignDeliveryStatusCounts([
        { status: "UNKNOWN", count: 4 },
        { status: "SMTP_ACCEPTED", count: 3 },
        { status: "DELIVERED", count: 2 },
        { status: "BOUNCED", count: 1 },
        { status: "FAILED", count: 5 },
        { status: "DSN_REPORTED_DELIVERED", count: 6 },
        { status: "PROVIDER_VERIFIED_DELIVERED", count: 7 },
        { status: "DELAYED", count: 8 },
    ]);

    assert.deepEqual(counts, {
        UNKNOWN: 4,
        SMTP_ACCEPTED: 3,
        DELIVERED: 2,
        BOUNCED: 1,
        FAILED: 5,
        DSN_REPORTED_DELIVERED: 6,
        PROVIDER_VERIFIED_DELIVERED: 7,
        DELAYED: 8,
    });
    assert.deepEqual(campaignDeliveryStatusBreakdown(counts), [
        { status: "SMTP_ACCEPTED", count: 3 },
        { status: "DELIVERED", count: 2 },
        { status: "BOUNCED", count: 1 },
        { status: "FAILED", count: 5 },
        { status: "UNKNOWN", count: 4 },
        { status: "DSN_REPORTED_DELIVERED", count: 6 },
        { status: "PROVIDER_VERIFIED_DELIVERED", count: 7 },
        { status: "DELAYED", count: 8 },
    ]);
});

test("bounce-adjusted engagement rates exclude hard bounces and return null at zero denominator", () => {
    assert.deepEqual(campaignEngagementRates(2, 1, 5, 2), {
        denominator: 3,
        opens: 2 / 3,
        clicks: 1 / 3,
    });
    assert.deepEqual(campaignEngagementRates(0, 0, 2, 2), {
        denominator: 0,
        opens: null,
        clicks: null,
    });
});

test("delivery capability flags reflect whether bounce polling is configured", () => {
    assert.deepEqual(campaignDeliveryCapabilities, {
        confirmedDelivery: envVars.MAILHUB_BOUNCE_POLLING_ENABLED,
        bounceClassification: envVars.MAILHUB_BOUNCE_POLLING_ENABLED,
    });
});

test("platform tracking aggregation accepts a global occurrence-time window", () => {
    const query = campaignTrackingAnalyticsQuery({
        occurredAt: {
            start: new Date("2026-03-01T00:00:00.000Z"),
            endExclusive: new Date("2026-03-08T00:00:00.000Z"),
        },
        activeOrganizationsOnly: true,
    }, false);

    assert.match(query.sql, /tracking_event\."occurredAt" >=/);
    assert.match(query.sql, /tracking_event\."occurredAt" </);
    assert.doesNotMatch(query.sql, /tracking_event\."organizationId" =/);
    assert.match(query.sql, /tracking_event\."isSuspectedBot"/);
    assert.match(query.sql, /active_organization\."isDeleted" = false/);
});

test("likely-delivered and pending counts exclude confirmed reached recipients", async () => {
    const source = await import("node:fs/promises");
    const implementation = await source.readFile(
        new URL("../src/app/module/mailHub/mailMarketing.service.ts", import.meta.url),
        "utf8",
    );
    assert.match(implementation, /COUNT\(\*\) FILTER\s*\(\s*WHERE recipient\."sentAt" <=/);
    assert.match(implementation, /COUNT\(\*\) FILTER\s*\(\s*WHERE recipient\."sentAt" >/);
    assert.match(implementation, /recipient\."deliveryStatus" = 'SMTP_ACCEPTED'/);
    assert.match(implementation, /recipient\."status" NOT IN \('FAILED', 'BOUNCED'\)/);
    assert.match(implementation, /delivery_event\."type" = 'FAILED'/);
    assert.match(implementation, /delivery_event\."type" = 'BOUNCED'/);
    assert.match(implementation, /tracking_event\."type" IN \('OPEN', 'CLICK'\)/);
    assert.match(implementation, /tracking_event\."isSuspectedBot" = false/);
    assert.match(implementation, /AND NOT EXISTS \([\s\S]*FROM "campaign_tracking_event" AS tracking_event[\s\S]*tracking_event\."isSuspectedBot" = false/);
    assert.match(implementation, /campaignDeliveryCapabilities\.bounceClassification\s*\?\s*prisma\.\$queryRaw/);
});

test("reached ignores bot-only events and verified-bounced or failed recipients", () => {
    const query = campaignDeliveryEvidenceCountsQuery({
        organizationId: "organization-id",
        createdAt: {
            start: new Date("2026-03-01T00:00:00.000Z"),
            endExclusive: new Date("2026-04-01T00:00:00.000Z"),
        },
        campaignStatus: "COMPLETED",
    });

    assert.match(query.sql, /COUNT\(DISTINCT "id"\) FILTER/);
    assert.match(query.sql, /"sentAt" IS NOT NULL/);
    assert.match(query.sql, /"type" IN \('OPEN', 'CLICK'\)/);
    assert.match(query.sql, /"isSuspectedBot" = false/);
    assert.match(query.sql, /bounce_event\."sourceVerified" = true/);
    assert.match(query.sql, /failed_event\."type" = 'FAILED'/);
    assert.match(query.sql, /campaign\."createdAt" >=/);
    assert.match(query.sql, /campaign\."createdAt" </);
    assert.match(query.sql, /campaign\."status" =/);
    assert.match(query.sql, /"bucket" = 'REACHED'/);
});

test("dashboard tracking totals equal the sum of the same campaign-details aggregates", () => {
    const campaignOneRows = [
        { type: "OPEN" as const, total: 3n, uniqueRecipients: 2n, suspectedBotEvents: 1n, eventsFromBouncedRecipients: 1n },
        { type: "CLICK" as const, total: 2n, uniqueRecipients: 1n, suspectedBotEvents: 1n, eventsFromBouncedRecipients: 0n },
    ];
    const campaignTwoRows = [
        { type: "OPEN" as const, total: 4n, uniqueRecipients: 3n, suspectedBotEvents: 0n, eventsFromBouncedRecipients: 0n },
        { type: "CLICK" as const, total: 5n, uniqueRecipients: 2n, suspectedBotEvents: 2n, eventsFromBouncedRecipients: 1n },
    ];
    const firstCampaign = summarizeCampaignTrackingAnalytics(campaignOneRows);
    const secondCampaign = summarizeCampaignTrackingAnalytics(campaignTwoRows);
    const dashboard = summarizeCampaignTrackingAnalytics([...campaignOneRows, ...campaignTwoRows]);

    assert.deepEqual(dashboard, {
        opens: {
            total: firstCampaign.opens.total + secondCampaign.opens.total,
            unique: firstCampaign.opens.unique + secondCampaign.opens.unique,
            suspectedBot: firstCampaign.opens.suspectedBot + secondCampaign.opens.suspectedBot,
        },
        clicks: {
            total: firstCampaign.clicks.total + secondCampaign.clicks.total,
            unique: firstCampaign.clicks.unique + secondCampaign.clicks.unique,
            suspectedBot: firstCampaign.clicks.suspectedBot + secondCampaign.clicks.suspectedBot,
        },
        eventsFromBouncedRecipients:
            (firstCampaign.eventsFromBouncedRecipients ?? 0) +
            (secondCampaign.eventsFromBouncedRecipients ?? 0),
    });

    const query = campaignTrackingAnalyticsQuery({
        organizationId: "organization-id",
        createdAt: {
            start: new Date("2026-03-01T00:00:00.000Z"),
            endExclusive: new Date("2026-04-01T00:00:00.000Z"),
        },
        campaignStatus: "COMPLETED",
    }, true);
    assert.match(query.sql, /campaign_tracking_event/);
    assert.match(query.sql, /campaign\."createdAt"/);
    assert.match(query.sql, /campaign\."status"/);
    assert.match(query.sql, /COUNT\(DISTINCT "recipientId"\)/);
});

test("campaign activity fills UTC date gaps without treating acceptance as delivery", () => {
    assert.deepEqual(buildCampaignDailyActivity(
        new Date("2026-03-07T00:00:00.000Z"),
        new Date("2026-03-10T00:00:00.000Z"),
        [{ date: "2026-03-09", accepted: 2, failed: 1 }],
    ), [
        { date: "2026-03-07", accepted: 0, failed: 0 },
        { date: "2026-03-08", accepted: 0, failed: 0 },
        { date: "2026-03-09", accepted: 2, failed: 1 },
    ]);
});

test("campaign analytics date filters reject invalid, reversed, or oversized ranges", () => {
    assert.equal(campaignAnalyticsQuerySchema.safeParse({
        from: "2026-02-30",
        to: "2026-03-01",
    }).success, false);
    assert.equal(campaignAnalyticsQuerySchema.safeParse({
        from: "2026-03-02",
        to: "2026-03-01",
    }).success, false);
    assert.equal(campaignAnalyticsQuerySchema.safeParse({
        from: "2025-01-01",
        to: "2026-01-02",
    }).success, false);

    const valid = campaignPerformanceQuerySchema.safeParse({
        from: "2026-03-01",
        to: "2026-03-31",
        status: "COMPLETED",
        sortBy: "accepted",
        sortOrder: "desc",
    });
    assert.equal(valid.success, true);
    if (valid.success) {
        assert.equal(valid.data.page, 1);
        assert.equal(valid.data.limit, 25);
    }
});

test("zero-recipient non-draft campaigns are identified as missing legacy snapshots", () => {
    assert.equal(hasMissingRecipientSnapshot("QUEUED", 0), true);
    assert.equal(hasMissingRecipientSnapshot("COMPLETED", 0), true);
    assert.equal(hasMissingRecipientSnapshot("DRAFT", 0), false);
    assert.equal(hasMissingRecipientSnapshot("QUEUED", 1), false);
});

test("dashboard counts submitted events, fills 14 local days, and ignores queued rows", () => {
    const now = new Date(2026, 2, 15, 12, 30);
    const { historyStart, todayStart, tomorrowStart, monthStart } = dashboardDateWindow(now);
    const key = (date: Date) => [
        date.getFullYear().toString().padStart(4, "0"),
        (date.getMonth() + 1).toString().padStart(2, "0"),
        date.getDate().toString().padStart(2, "0"),
    ].join("-");
    const dayTwelve = new Date(historyStart);
    dayTwelve.setDate(dayTwelve.getDate() + 12);
    const dayThirteen = new Date(historyStart);
    dayThirteen.setDate(dayThirteen.getDate() + 13);
    const history = buildDailySendingHistory(historyStart, [
        { date: key(historyStart), count: 2 },
        { date: key(dayThirteen), count: 1 },
    ], [{ date: key(dayTwelve), count: 3 }]);

    assert.deepEqual([todayStart.getDate(), tomorrowStart.getDate(), monthStart.getDate()], [15, 16, 1]);
    assert.equal(history.length, 14);
    assert.equal(history[0].submitted, 2);
    assert.equal(history[0].failed, 0);
    assert.equal(history[12].failed, 3);
    assert.equal(history[13].submitted, 1);
    assert.equal(history.slice(1, 12).every(({ submitted, failed }) => submitted === 0 && failed === 0), true);
});

test("sending-now candidates require an active worker and matching organization", () => {
    const campaigns = [
        { id: "campaign-1", organizationId: "org-1", status: "RUNNING", startedAt: null },
        { id: "campaign-1", organizationId: "org-1", status: "RUNNING", startedAt: null },
        { id: "campaign-2", organizationId: "org-1", status: "QUEUED", startedAt: null },
        { id: "campaign-3", organizationId: "org-2", status: "RUNNING", startedAt: null },
    ];

    assert.deepEqual(activeWorkerCampaignsForOrganization(
        "org-1",
        ["active-outbox"],
        [
            { id: "active-outbox", campaignId: "campaign-1" },
            { id: "queued-outbox", campaignId: "campaign-2" },
            { id: "foreign-outbox", campaignId: "campaign-3" },
        ],
        campaigns,
    ), [campaigns[0]]);
});

test("unread totals are unavailable until connected mailboxes have synchronized counts", () => {
    assert.equal(aggregateSyncedMailboxUnreadCounts([]), 0);
    assert.equal(aggregateSyncedMailboxUnreadCounts([
        { connectionStatus: "CONNECTED", syncStatus: "SYNCED", unreadCount: null },
    ]), null);
    assert.equal(aggregateSyncedMailboxUnreadCounts([
        { connectionStatus: "CONNECTED", syncStatus: "SYNCED", unreadCount: 2 },
        { connectionStatus: "CONNECTED", syncStatus: "SYNCED", unreadCount: 3 },
    ]), 5);
    assert.equal(aggregateSyncedMailboxUnreadCounts([
        { connectionStatus: "CONNECTED", syncStatus: "PENDING", unreadCount: 0 },
    ]), null);
});

test("worker connectivity distinguishes available, offline, and unavailable dashboard states", () => {
    assert.equal(campaignWorkerStatus(1), "available");
    assert.equal(campaignWorkerStatus(0), "offline");
});

test("attention items expose legacy snapshots, worker failures, and degraded dashboard metrics", () => {
    const base = {
        failedCount: 0,
        campaignsMissingSnapshots: [{ id: "legacy", name: "Old campaign" }],
        stalledCampaigns: [{ id: "stalled", name: "Stalled campaign", status: "QUEUED" }],
        pendingCampaignCount: 2,
        mailboxes: [],
        degradedMetrics: ["campaignsThisMonth"],
    };
    const offline = buildDashboardAttentionItems({ ...base, workerStatus: "offline" });
    assert.equal(offline.some((item) => item.type === "campaign-snapshot"), true);
    assert.equal(offline.some((item) => item.type === "worker-status"), true);
    assert.equal(offline.some((item) => item.type === "campaign-stalled"), false);
    assert.equal(offline.some((item) => item.type === "dashboard-data"), true);

    const unavailable = buildDashboardAttentionItems({ ...base, workerStatus: "unavailable" });
    assert.equal(unavailable.some((item) => item.id === "campaign-worker-unavailable"), true);
    const available = buildDashboardAttentionItems({ ...base, workerStatus: "available" });
    assert.equal(available.some((item) => item.id === "campaign-stalled-stalled"), true);
    const idleOffline = buildDashboardAttentionItems({
        ...base,
        pendingCampaignCount: 0,
        workerStatus: "offline",
    });
    assert.equal(idleOffline.some((item) => item.id === "campaign-worker-offline"), true);
});
