import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { NextFunction, Request, Response } from "express";
import { Prisma } from "../prisma/generated/prisma/client";
import { AppError } from "../src/app/errorHelpers/AppError";
import { signCursor } from "../src/app/lib/signedCursor";
import { errorHandler } from "../src/app/middleware/globalHandlers";
import {
    createRetryFailedCampaignService,
    createCampaignRecipientPage,
    campaignRecipientQueryFailure,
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
import { campaignDeliveryEvidenceCountsQuery } from "../src/app/module/mailHub/campaignTrackingAnalytics";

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

test("campaign delivery evidence counts deduplicate signals and keep reached separate from waiting", async () => {
    const query = campaignDeliveryEvidenceCountsQuery({
        organizationId: orgA,
        campaignId: campaignA,
    });
    const compactQuery = query.sql.replace(/\s+/g, " ");
    assert.match(compactQuery, /COUNT\(DISTINCT "id"\) FILTER \( WHERE "everAccepted" \)/);
    assert.match(compactQuery, /COUNT\(DISTINCT "id"\) FILTER \( WHERE "bucket" = 'REACHED' \)/);
    assert.match(compactQuery, /tracking_event\."type" IN \('OPEN', 'CLICK'\)/);
    assert.match(compactQuery, /tracking_event\."isSuspectedBot" = false/);
    assert.match(compactQuery, /bounce_event\."type" = 'BOUNCED'.*bounce_event\."sourceVerified" = true/);
    assert.match(compactQuery, /failed_event\."type" = 'FAILED'/);
    assert.match(compactQuery, /CASE WHEN "hasVerifiedBounce" OR "hasFailedEvent".*THEN 'BOUNCED_FAILED' WHEN "hasReachedSignal" THEN 'REACHED'/);
    assert.match(compactQuery, /recipient\."sentAt" IS NOT NULL OR EXISTS .*accepted_event\."type" = 'SMTP_ACCEPTED'/);

    const service = await readFile(
        new URL("../src/app/module/mailHub/campaignDetails.service.ts", import.meta.url),
        "utf8",
    );
    assert.match(
        service,
        /AND NOT EXISTS \(\s*SELECT 1\s+FROM "campaign_tracking_event" AS tracking_event[\s\S]*?tracking_event\."type" IN \('OPEN', 'CLICK'\)[\s\S]*?tracking_event\."isSuspectedBot" = false\s*\)/,
    );
    assert.match(
        service,
        /recipient\."status" NOT IN \('FAILED', 'BOUNCED'\)[\s\S]*?delivery_event\."type" = 'FAILED'[\s\S]*?delivery_event\."type" = 'BOUNCED'/,
    );
    assert.match(service, /WHERE recipient\."sentAt" <=/);
    assert.match(service, /WHERE recipient\."sentAt" >/);
    assert.match(
        service,
        /deliveryStatus: "FAILED",[\s\S]*?deliveryEvents: \{\s*none: \{ type: "BOUNCED", sourceVerified: true \}/,
    );
    assert.match(service, /deliveryStatuses\.FAILED = failedWithoutBounceCount/);
});

test("recipient query failures log safe Prisma metadata, retain the cause, and keep the generic API error", () => {
    const originalError = new Prisma.PrismaClientKnownRequestError(
        "recipient@example.invalid password=private-value cookie=private-cookie",
        {
            code: "P2022",
            clientVersion: "test",
            meta: { modelName: "CampaignRecipient", column: "submittedAt" },
        },
    );
    const logEntries: Array<{ message: string; metadata: Record<string, unknown> }> = [];
    const failure = campaignRecipientQueryFailure(originalError, {
        requestId: "00000000-0000-4000-8000-000000000010",
        organizationId: orgA,
        campaignId: campaignA,
        operation: "campaignRecipient.findMany",
    }, (message, metadata) => {
        logEntries.push({ message, metadata });
    });

    assert.equal(failure.statusCode, 500);
    assert.equal(failure.message, "Campaign recipients could not be retrieved.");
    assert.equal(failure.cause, originalError);
    assert.deepEqual(logEntries, [{
        message: "Campaign recipients could not be retrieved.",
        metadata: {
            requestId: "00000000-0000-4000-8000-000000000010",
            organizationId: orgA,
            campaignId: campaignA,
            prismaErrorCode: "P2022",
            model: "CampaignRecipient",
            column: "submittedAt",
            operation: "campaignRecipient.findMany",
        },
    }]);
    assert.doesNotMatch(JSON.stringify(logEntries), /recipient@example\.invalid|private-value|private-cookie|password|cookie/);

    let responseStatus = 0;
    let responseBody: unknown;
    const request = {
        requestId: "00000000-0000-4000-8000-000000000010",
        method: "GET",
        originalUrl: `/api/v1/mail-hub/organizations/${orgA}/campaigns/${campaignA}/recipients?limit=50`,
        path: `/api/v1/mail-hub/organizations/${orgA}/campaigns/${campaignA}/recipients`,
        mailHubBaseUrl: "/api/v1/mail-hub",
        baseUrl: "/api/v1/mail-hub",
        route: { path: "/organizations/:organizationId/campaigns/:campaignId/recipients" },
    } as unknown as Request;
    const response = {
        headersSent: false,
        status(code: number) {
            responseStatus = code;
            return response;
        },
        json(body: unknown) {
            responseBody = body;
            return response;
        },
    } as unknown as Response;
    const originalConsoleError = console.error;
    console.error = () => undefined;
    try {
        errorHandler(failure, request, response, (() => undefined) as NextFunction);
    } finally {
        console.error = originalConsoleError;
    }

    assert.equal(responseStatus, 500);
    assert.deepEqual(
        (responseBody as { success: boolean; error: { code: string; message: string } }).error,
        {
            code: "INTERNAL_SERVER_ERROR",
            message: "Campaign recipients could not be retrieved.",
        },
    );
    assert.doesNotMatch(JSON.stringify(responseBody), /P2022|private-value|private-cookie|recipient@example\.invalid/);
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
            createdAt: new Date("2026-11-14T00:02:00.000Z"),
        }],
    }, new Date("2026-11-14T00:00:01.000Z"));
    assert.deepEqual(Object.keys(result).sort(), [
        "attemptCount",
        "deliveryAttempts",
        "deliveryStatus",
        "deliveryStatusAt",
        "deliveryTimeline",
        "eligibleForManualRetry",
        "email",
        "emailFormatValid",
        "emailOwnershipVerifiedAt",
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
    assert.equal(result.emailFormatValid, true);
    assert.equal(result.emailOwnershipVerifiedAt, null);
    assert.equal(result.deliveryStatus, "SMTP_ACCEPTED");
    assert.equal(result.deliveryStatusAt, "2026-11-14T00:00:00.000Z");
    assert.deepEqual(result.latestDeliveryEvent, {
        type: "SMTP_ACCEPTED",
        summary: "SMTP server accepted the message.",
        occurredAt: "2026-11-14T00:00:00.000Z",
        source: null,
        sourceVerified: true,
        correlationVerified: false,
        originAuthenticated: false,
    });
    assert.deepEqual(result.deliveryTimeline.map(({ type }) => type), ["SMTP_ACCEPTED", "FAILED"]);
    assert.equal(result.openedAt, "2026-11-14T00:05:00.000Z");
    assert.deepEqual(result.deliveryAttempts, [{
        attemptNumber: 2,
        status: "FAILED",
        errorCode: "DELIVERY_FAILED",
        providerResponseCode: null,
        providerMessage: "Delivery attempt failed.",
        createdAt: "2026-11-14T00:02:00.000Z",
        submittedAt: null,
    }]);
    assert.equal(result.nextRetryAt, null);
    assert.equal(result.eligibleForManualRetry, false);
});

test("public recipient projection reports syntax and persisted ownership verification separately", () => {
    const verifiedAt = new Date("2026-11-14T00:03:00.000Z");
    const verified = toPublicCampaignRecipient({
        id: "verified-contact",
        status: "PENDING",
        deliveryStatus: "UNKNOWN",
        deliveryStatusAt: null,
        attemptCount: 0,
        lastErrorCode: null,
        sentAt: null,
        openedAt: null,
        providerMessageId: null,
        contact: {
            email: "person@example.invalid",
            emailVerifiedAt: verifiedAt,
        },
    });
    const invalid = toPublicCampaignRecipient({
        id: "invalid-contact",
        status: "PENDING",
        deliveryStatus: "UNKNOWN",
        deliveryStatusAt: null,
        attemptCount: 0,
        lastErrorCode: "INVALID_EMAIL",
        sentAt: null,
        openedAt: null,
        providerMessageId: null,
        contact: { email: "not-an-email" },
    });

    assert.equal(verified.emailFormatValid, true);
    assert.equal(verified.emailOwnershipVerifiedAt, verifiedAt.toISOString());
    assert.equal(invalid.emailFormatValid, false);
    assert.equal(invalid.emailOwnershipVerifiedAt, null);
});

test("legacy delivered events do not claim authenticated DSN origin", () => {
    const result = toPublicCampaignRecipient({
        id: "recipient-id",
        status: "SENT",
        deliveryStatus: "DELIVERED",
        deliveryStatusAt: new Date("2026-11-14T00:02:00.000Z"),
        attemptCount: 1,
        lastErrorCode: null,
        sentAt: new Date("2026-11-14T00:00:00.000Z"),
        openedAt: null,
        providerMessageId: "accepted-message-id",
        contact: { email: "person@example.invalid" },
        deliveryEvents: [{
            type: "DELIVERED",
            source: "DSN",
            sourceVerified: true,
            bounceClass: null,
            enhancedStatus: "2.0.0",
            occurredAt: new Date("2026-11-14T00:02:00.000Z"),
        }],
    });

    assert.equal(result.deliveryStatus, "DELIVERED");
    assert.deepEqual(result.latestDeliveryEvent, {
        type: "DELIVERED",
        summary: "Delivery event recorded; origin authentication is not established.",
        occurredAt: "2026-11-14T00:02:00.000Z",
        source: "DSN",
        sourceVerified: true,
        correlationVerified: false,
        originAuthenticated: false,
    });
});

test("DSN-reported delivery is distinguished from provider-authenticated delivery", () => {
    const result = toPublicCampaignRecipient({
        id: "recipient-id",
        status: "SENT",
        deliveryStatus: "DSN_REPORTED_DELIVERED",
        deliveryStatusAt: new Date("2026-11-14T00:02:00.000Z"),
        attemptCount: 1,
        lastErrorCode: null,
        sentAt: new Date("2026-11-14T00:00:00.000Z"),
        openedAt: null,
        providerMessageId: "accepted-message-id",
        contact: { email: "person@example.invalid" },
        deliveryEvents: [{
            id: "dsn-delivered",
            type: "DSN_REPORTED_DELIVERED",
            source: "DSN",
            sourceVerified: false,
            correlationVerified: true,
            originAuthenticated: false,
            bounceClass: null,
            enhancedStatus: "2.0.0",
            occurredAt: new Date("2026-11-14T00:02:00.000Z"),
        }],
    });

    assert.equal(result.deliveryStatus, "DSN_REPORTED_DELIVERED");
    assert.equal(result.latestDeliveryEvent?.summary, "Delivery reported by DSN; report origin is not authenticated.");
    assert.equal(result.latestDeliveryEvent?.correlationVerified, true);
    assert.equal(result.latestDeliveryEvent?.originAuthenticated, false);
    assert.deepEqual(result.deliveryTimeline.map(({ type }) => type), ["DSN_REPORTED_DELIVERED"]);
});

test("recipient timeline orders only persisted events with actual timestamps", () => {
    const submittedAt = new Date("2026-11-14T00:00:00.000Z");
    const result = toPublicCampaignRecipient({
        id: "recipient-id",
        status: "SENT",
        deliveryStatus: "DSN_REPORTED_DELIVERED",
        deliveryStatusAt: new Date("2026-11-14T00:04:00.000Z"),
        attemptCount: 1,
        lastErrorCode: null,
        sentAt: submittedAt,
        openedAt: new Date("2026-11-14T00:02:00.000Z"),
        providerMessageId: "accepted-message-id",
        contact: { email: "person@example.invalid" },
        deliveryAttempts: [{
            id: "attempt-1",
            attemptNumber: 1,
            status: "SENT",
            errorCode: null,
            providerResponseCode: null,
            providerMessage: null,
            createdAt: new Date("2026-11-14T00:01:00.000Z"),
            submittedAt,
        }],
        deliveryEvents: [
            {
                id: "delivery-unknown-time",
                type: "DELIVERED",
                source: "DSN",
                sourceVerified: true,
                bounceClass: null,
                occurredAt: null,
            },
            {
                id: "delivery-reported",
                type: "DSN_REPORTED_DELIVERED",
                source: "DSN",
                sourceVerified: false,
                correlationVerified: true,
                originAuthenticated: false,
                bounceClass: null,
                occurredAt: new Date("2026-11-14T00:04:00.000Z"),
            },
            {
                id: "smtp-accepted",
                type: "SMTP_ACCEPTED",
                source: "SMTP",
                sourceVerified: true,
                bounceClass: null,
                occurredAt: new Date("2026-11-14T00:01:00.000Z"),
            },
        ],
        trackingEvents: [
            {
                id: "open-1",
                type: "OPEN",
                occurredAt: new Date("2026-11-14T00:02:00.000Z"),
                isSuspectedBot: false,
            },
            {
                id: "click-1",
                type: "CLICK",
                occurredAt: new Date("2026-11-14T00:03:00.000Z"),
                isSuspectedBot: true,
            },
        ],
    });

    assert.deepEqual(result.deliveryTimeline.map(({ type }) => type), [
        "SUBMITTED",
        "SMTP_ACCEPTED",
        "OPENED",
        "CLICKED",
        "DSN_REPORTED_DELIVERED",
    ]);
    assert.equal(result.deliveryTimeline[4].correlationVerified, true);
    assert.equal(result.deliveryTimeline[4].originAuthenticated, false);
    assert.equal(result.deliveryTimeline[3].isSuspectedBot, true);
});

test("missing event types do not create synthetic timeline entries", () => {
    const result = toPublicCampaignRecipient({
        id: "recipient-id",
        status: "SENT",
        deliveryStatus: "SMTP_ACCEPTED",
        deliveryStatusAt: null,
        attemptCount: 1,
        lastErrorCode: null,
        sentAt: new Date("2026-11-14T00:00:00.000Z"),
        openedAt: new Date("2026-11-14T00:05:00.000Z"),
        providerMessageId: "accepted-message-id",
        contact: { email: "person@example.invalid" },
        deliveryEvents: [{
            id: "smtp-event",
            type: "SMTP_ACCEPTED",
            source: "SMTP",
            sourceVerified: true,
            bounceClass: null,
            occurredAt: new Date("2026-11-14T00:00:00.000Z"),
        }],
    });

    assert.deepEqual(result.deliveryTimeline.map(({ type }) => type), ["SMTP_ACCEPTED"]);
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
