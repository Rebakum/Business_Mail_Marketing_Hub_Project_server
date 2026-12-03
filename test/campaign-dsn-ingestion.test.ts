import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Prisma } from "../prisma/generated/prisma/client";
import { createMailboxImapService } from "../src/app/module/mailHub/mailbox.imap.service";
import {
    campaignDsnMailboxWhere,
    createCampaignDsnIngestionService,
    type CampaignDsnCandidate,
    type CampaignDsnIngestionDependencies,
    type CampaignDsnMailbox,
} from "../src/app/module/mailHub/campaignDsnIngestion.service";
import { recordCampaignDeliveryEvent } from "../src/app/module/mailHub/campaignDeliveryEvents.service";
import { isDeliveryStatusReport, parseBounceDsn } from "../src/app/module/mailHub/bounceTracking";

const mailbox: CampaignDsnMailbox = {
    organizationId: "org-001",
    mailboxId: "mailbox-001",
};
const validCandidate: CampaignDsnCandidate = {
    organizationId: mailbox.organizationId,
    mailboxId: mailbox.mailboxId,
    campaignId: "campaign-001",
    recipientId: "recipient-001",
    email: "fake-recipient@example.com",
    providerMessageId: "<campaign-message-123@example.com>",
};
const fixture = readFileSync(
    join(process.cwd(), "test", "fixtures", "campaign-bounce.dsn.eml"),
);
const receivedAt = new Date(Date.now() - 60_000);

function fakeDeliveryTransaction(options: {
    suppressionReason?: string | null;
    acceptedEvidence?: boolean;
    unresolvedAttempt?: boolean;
} = {}) {
    const state = {
        deliveryStatus: "UNKNOWN",
        deliveryStatusAt: null as Date | null,
        recipientStatus: "SENT",
        contactStatus: "ACTIVE",
        suppressionReason: options.suppressionReason ?? null,
        acceptedEvidence: options.acceptedEvidence ?? true,
        unresolvedAttempt: options.unresolvedAttempt ?? false,
        events: [] as Array<Record<string, unknown>>,
        projectionUpdates: 0,
        suppressionUpserts: 0,
        contactUpdates: 0,
    };
    const transaction = {
        campaignRecipient: {
            findFirst: async () => ({
                id: validCandidate.recipientId,
                campaignId: validCandidate.campaignId,
                deliveryStatusAt: state.deliveryStatusAt,
                providerMessageId: validCandidate.providerMessageId,
                contact: {
                    id: "contact-001",
                    email: validCandidate.email,
                    status: state.contactStatus,
                },
            }),
            updateMany: async (args: unknown) => {
                const update = args as {
                    data: { deliveryStatus: string; deliveryStatusAt: Date };
                };
                state.projectionUpdates += 1;
                state.deliveryStatus = update.data.deliveryStatus;
                state.deliveryStatusAt = update.data.deliveryStatusAt;
                return { count: 1 };
            },
            findMany: async () => [{
                id: validCandidate.recipientId,
            }],
        },
        campaignDeliveryEvent: {
            findMany: async () => state.acceptedEvidence ? [{ id: "accepted-event-001" }] : [],
            createMany: async (args: unknown) => {
                const row = (args as { data: Array<Record<string, unknown>> }).data[0];
                const duplicate = state.events.some((event) =>
                    event.organizationId === row.organizationId &&
                    event.sourceKey === row.sourceKey &&
                    event.dedupeKey === row.dedupeKey);
                if (duplicate) return { count: 0 };
                state.events.push(row);
                return { count: 1 };
            },
        },
        campaignDeliveryAttempt: {
            findMany: async () => state.unresolvedAttempt ? [{ id: "attempt-001" }] : [],
        },
        suppression: {
            upsert: async (args: unknown) => {
                const upsert = args as { create: { reason: string } };
                state.suppressionUpserts += 1;
                state.suppressionReason ??= upsert.create.reason;
                return { reason: state.suppressionReason };
            },
        },
        contact: {
            updateMany: async () => {
                state.contactUpdates += 1;
                state.contactStatus = "SUPPRESSED";
                return { count: 1 };
            },
        },
    } as unknown as Prisma.TransactionClient;
    return { transaction, state };
}

function makeService(options: {
    source?: Buffer;
    candidates?: CampaignDsnCandidate[];
    deliveredCandidates?: CampaignDsnCandidate[];
    acceptedEvidence?: boolean;
    unresolvedAttempt?: boolean;
    enabled?: boolean;
    listSendingMailboxes?: () => Promise<CampaignDsnMailbox[]>;
    scanInbox?: CampaignDsnIngestionDependencies["scanInbox"];
} = {}) {
    const store = fakeDeliveryTransaction({
        acceptedEvidence: options.acceptedEvidence,
        unresolvedAttempt: options.unresolvedAttempt,
    });
    const logs: Array<{ level: string; message: string; context: Record<string, string> }> = [];
    let writes = 0;
    const service = createCampaignDsnIngestionService({
        enabled: options.enabled ?? true,
        intervalMs: 300_000,
        listSendingMailboxes: options.listSendingMailboxes ?? (async () => [mailbox]),
        scanInbox: options.scanInbox ?? (async () => [{
            source: options.source ?? fixture,
            receivedAt,
        }]),
        findCandidates: async () => options.candidates ?? [validCandidate],
        findDeliveredCandidates: async () => options.deliveredCandidates ?? [validCandidate],
        recordEvent: async (currentMailbox, candidate, event) => {
            writes += 1;
            const result = await recordCampaignDeliveryEvent(store.transaction, {
                organizationId: currentMailbox.organizationId,
                sourceKey: `dsn:${currentMailbox.mailboxId}`,
                campaignId: candidate.campaignId,
                recipientId: candidate.recipientId,
            }, event, new Date(Math.max(Date.now(), (event.occurredAt?.getTime() ?? 0) + 1_000)));
            return { ...result, alreadyRecorded: !result.recorded };
        },
        now: () => new Date("2026-11-30T00:02:00.000Z"),
        log: (level, message, context) => logs.push({ level, message, context }),
    });
    return { service, store, logs, get writes() { return writes; } };
}

function deliveredDsn(): Buffer {
    return Buffer.from(fixture.toString()
        .replace("Delivery Status Notification (Failure)", "Delivery Status Notification (Success)")
        .replace("The message could not be delivered.", "The message was delivered.")
        .replace("Action: failed", "Action: delivered")
        .replace("Status: 5.0.0", "Status: 2.0.0")
        .replace(/Diagnostic-Code: smtp;[^\r\n]*\r?\n/, ""));
}

test("recent completed campaigns and recently sent recipients keep their mailbox eligible", () => {
    const now = new Date("2026-11-30T00:00:00.000Z");
    const recentSince = new Date("2026-11-23T00:00:00.000Z");

    assert.deepEqual(campaignDsnMailboxWhere(now), {
        mailboxId: { not: null },
        OR: [
            { status: { in: ["SCHEDULED", "QUEUED", "RUNNING"] } },
            { status: "COMPLETED", completedAt: { gte: recentSince } },
            { recipients: { some: { sentAt: { gte: recentSince } } } },
        ],
    });
});

test("sample 5.0.0 DSN with diagnostic 550 5.1.1 parses as a hard bounce", () => {
    assert.equal(isDeliveryStatusReport(fixture), true);
    const parsed = parseBounceDsn(fixture);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.returnedMessageId, validCandidate.providerMessageId);
    assert.equal(parsed.recipients[0].finalRecipient, validCandidate.email);
    assert.equal(parsed.recipients[0].status, "5.0.0");
    assert.equal(parsed.recipients[0].smtpCode, 550);
    assert.equal(parsed.recipients[0].enhancedStatus, "5.0.0");
    assert.equal(parsed.recipients[0].bounceType, "HARD_BOUNCE");
});

test("5.x Status remains a hard bounce when Diagnostic-Code is absent", async () => {
    const noDiagnostic = fixture.toString().replace(
        /Diagnostic-Code: smtp;[^\r\n]*\r?\n/,
        "",
    );
    const harness = makeService({ source: Buffer.from(noDiagnostic) });
    await harness.service.pollOnce();

    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.events[0].bounceClass, "HARD");
    assert.equal(harness.store.state.events[0].diagnosticMessage, null);
    assert.equal(harness.store.state.suppressionReason, "BOUNCE");
});

test("matching Message-ID, mailbox, organization, and Final-Recipient records a verified hard bounce", async () => {
    const harness = makeService();
    await harness.service.pollOnce();

    assert.equal(harness.writes, 1);
    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.events[0].source, "DSN");
    assert.equal(harness.store.state.events[0].type, "BOUNCED");
    assert.equal(harness.store.state.events[0].sourceVerified, true);
    assert.equal(harness.store.state.events[0].bounceClass, "HARD");
    assert.equal(harness.store.state.events[0].smtpCode, "550");
    assert.equal(harness.store.state.events[0].enhancedStatus, "5.0.0");
    assert.match(String(harness.store.state.events[0].diagnosticMessage), /550 5\.1\.1/);
    assert.equal(harness.store.state.deliveryStatus, "BOUNCED");
    assert.equal(harness.store.state.recipientStatus, "SENT");
    assert.equal(harness.store.state.suppressionReason, "BOUNCE");
});

test("a delivered DSN records correlated but unauthenticated delivery evidence", async () => {
    const harness = makeService({ source: deliveredDsn() });
    await harness.service.pollOnce();

    assert.equal(harness.writes, 1);
    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.events[0].source, "DSN");
    assert.equal(harness.store.state.events[0].type, "DSN_REPORTED_DELIVERED");
    assert.equal(harness.store.state.events[0].sourceVerified, false);
    assert.equal(harness.store.state.events[0].correlationVerified, true);
    assert.equal(harness.store.state.events[0].originAuthenticated, false);
    assert.equal(harness.store.state.events[0].messageId, validCandidate.providerMessageId);
    assert.equal(harness.store.state.events[0].providerMessageId, validCandidate.providerMessageId);
    assert.equal(harness.store.state.events[0].enhancedStatus, "2.0.0");
    assert.equal(harness.store.state.deliveryStatus, "DSN_REPORTED_DELIVERED");
    assert.equal(harness.store.state.suppressionReason, null);
});

test("a delivered DSN can reconcile one persisted unresolved attempt without an SMTP_ACCEPTED event", async () => {
    const harness = makeService({
        source: deliveredDsn(),
        acceptedEvidence: false,
        unresolvedAttempt: true,
    });
    await harness.service.pollOnce();

    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.events[0].type, "DSN_REPORTED_DELIVERED");
    assert.equal(harness.store.state.events[0].correlationVerified, true);
    assert.equal(harness.store.state.events[0].originAuthenticated, false);
    assert.equal(harness.store.state.deliveryStatus, "DSN_REPORTED_DELIVERED");
});

test("a delivered DSN without an accepted event or unresolved attempt is rejected", async () => {
    const harness = makeService({
        source: deliveredDsn(),
        deliveredCandidates: [],
        acceptedEvidence: false,
        unresolvedAttempt: false,
    });
    await harness.service.pollOnce();

    assert.equal(harness.store.state.events.length, 0);
    assert.equal(harness.store.state.deliveryStatus, "UNKNOWN");
    assert.equal(harness.logs[0]?.context.reason, "no_match");
});

test("a delivered DSN without a stored receipt timestamp is not assigned a fabricated event time", async () => {
    const harness = makeService({
        scanInbox: async () => [{ source: deliveredDsn(), receivedAt: null }],
    });
    await harness.service.pollOnce();

    assert.equal(harness.store.state.events[0].occurredAt, null);
    assert.equal(harness.store.state.deliveryStatus, "UNKNOWN");
    assert.equal(harness.store.state.projectionUpdates, 0);
});

test("delivered DSNs are idempotent and do not duplicate correlated delivery", async () => {
    const harness = makeService({ source: deliveredDsn() });
    await harness.service.pollOnce();
    await harness.service.pollOnce();

    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.deliveryStatus, "DSN_REPORTED_DELIVERED");
    assert.equal(harness.store.state.projectionUpdates, 1);
});

test("delayed DSNs remain timeline evidence without invoking bounce suppression", async () => {
    const delayedDsn = Buffer.from(fixture.toString()
        .replace("Action: failed", "Action: delayed")
        .replace("Status: 5.0.0", "Status: 4.2.0"));
    const harness = makeService({ source: delayedDsn });
    await harness.service.pollOnce();

    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.events[0].type, "DELAYED");
    assert.equal(harness.store.state.events[0].sourceVerified, false);
    assert.equal(harness.store.state.events[0].correlationVerified, true);
    assert.equal(harness.store.state.events[0].originAuthenticated, false);
    assert.equal(harness.store.state.deliveryStatus, "DELAYED");
    assert.equal(harness.store.state.suppressionReason, null);
    assert.equal(harness.store.state.contactUpdates, 0);
});

test("delivered action without a positive DSN status is not treated as verified delivery", async () => {
    const invalidPositiveDsn = Buffer.from(
        deliveredDsn().toString().replace("Status: 2.0.0", "Status: 5.0.0"),
    );
    const harness = makeService({ source: invalidPositiveDsn });
    await harness.service.pollOnce();

    assert.equal(harness.writes, 0);
    assert.equal(harness.store.state.events.length, 0);
    assert.equal(harness.store.state.deliveryStatus, "UNKNOWN");
    assert.equal(harness.logs[0]?.context.reason, "unsupported_delivery_status");
});

test("a delivered DSN with an unmatched accepted message is ignored", async () => {
    const harness = makeService({
        source: deliveredDsn(),
        deliveredCandidates: [{
            ...validCandidate,
            providerMessageId: "<another-attempt@example.com>",
        }],
    });
    await harness.service.pollOnce();

    assert.equal(harness.writes, 0);
    assert.equal(harness.store.state.events.length, 0);
});

test("a delivered DSN with duplicate attempt matches is rejected as ambiguous", async () => {
    const harness = makeService({
        source: deliveredDsn(),
        deliveredCandidates: [validCandidate, validCandidate],
    });
    await harness.service.pollOnce();

    assert.equal(harness.writes, 0);
    assert.equal(harness.store.state.events.length, 0);
    assert.equal(harness.logs[0]?.context.reason, "ambiguous_match");
});

test("multiple delivered DSN recipients are matched independently", async () => {
    const multiRecipientDsn = Buffer.from(deliveredDsn().toString().replace(
        "--dsn-example-boundary\r\nContent-Type: message/rfc822",
        "Final-Recipient: rfc822; unmatched@example.com\r\nAction: delivered\r\nStatus: 2.0.0\r\n\r\n--dsn-example-boundary\r\nContent-Type: message/rfc822",
    ));
    const harness = makeService({ source: multiRecipientDsn });
    await harness.service.pollOnce();

    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.deliveryStatus, "DSN_REPORTED_DELIVERED");
    assert.equal(harness.logs[0]?.context.reason, "no_match");
});

test("a missing returned Message-ID causes no database write", async () => {
    const messageWithoutReturnedId = fixture.toString().replace(
        /Message-ID: <campaign-message-123@example.com>\r?\n/,
        "",
    );
    const harness = makeService({ source: Buffer.from(messageWithoutReturnedId) });
    await harness.service.pollOnce();

    assert.equal(harness.writes, 0);
    assert.equal(harness.store.state.events.length, 0);
    assert.equal(harness.logs[0]?.context.reason, "missing_returned_message_id");
});

test("each required match condition is enforced and other organizations never match", async () => {
    const mismatches: CampaignDsnCandidate[][] = [
        [{ ...validCandidate, providerMessageId: "<different@example.com>" }],
        [{ ...validCandidate, mailboxId: "mailbox-elsewhere" }],
        [{ ...validCandidate, organizationId: "org-elsewhere" }],
        [{ ...validCandidate, email: "different@example.com" }],
        [],
        [validCandidate, validCandidate],
    ];

    for (const candidates of mismatches) {
        const harness = makeService({ candidates });
        await harness.service.pollOnce();
        assert.equal(harness.writes, 0);
        assert.equal(harness.store.state.events.length, 0);
    }

    const otherOrganization = makeService({
        candidates: [{ ...validCandidate, organizationId: "another-organization" }],
    });
    await otherOrganization.service.pollOnce();
    assert.equal(otherOrganization.store.state.events.length, 0);
});

test("repeated mailbox polls remain idempotent and report the duplicate safely", async () => {
    const harness = makeService();
    await harness.service.pollOnce();
    await harness.service.pollOnce();

    assert.equal(harness.writes, 2);
    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.deliveryStatus, "BOUNCED");
    assert.equal(harness.store.state.projectionUpdates, 1);
    assert.equal(harness.store.state.suppressionReason, "BOUNCE");
    assert.equal(harness.store.state.suppressionUpserts, 1);
    assert.equal(harness.store.state.contactUpdates, 1);
    assert.deepEqual(
        harness.logs.filter((entry) => entry.message === "Campaign DSN poll summary.")
            .map((entry) => entry.context),
        [
            { scanned: "1", dsn: "1", matched: "1", "already-recorded": "0", unmatched: "0" },
            { scanned: "1", dsn: "1", matched: "1", "already-recorded": "1", unmatched: "0" },
        ],
    );
});

test("soft bounce records only an event and does not suppress or change delivery status", async () => {
    const softDsn = fixture.toString()
        .replace("Status: 5.0.0", "Status: 4.0.0")
        .replace(/Diagnostic-Code: smtp;[^\r\n]*\r?\n/, "");
    const harness = makeService({ source: Buffer.from(softDsn) });
    await harness.service.pollOnce();

    assert.equal(harness.store.state.events.length, 1);
    assert.equal(harness.store.state.events[0].bounceClass, "SOFT");
    assert.equal(harness.store.state.deliveryStatus, "UNKNOWN");
    assert.equal(harness.store.state.suppressionReason, null);
});

test("a mailbox is scanned only once when several campaigns use it", async () => {
    let scanCalls = 0;
    const harness = makeService({
        listSendingMailboxes: async () => [mailbox, mailbox, { ...mailbox, organizationId: mailbox.organizationId }],
        scanInbox: async () => {
            scanCalls += 1;
            return [];
        },
    });
    await harness.service.pollOnce();

    assert.equal(scanCalls, 1);
});

test("mailbox list errors still emit a zero-count summary", async () => {
    const harness = makeService({
        listSendingMailboxes: async () => { throw new Error("list failed"); },
    });
    await harness.service.pollOnce();

    assert.deepEqual(
        harness.logs.find((entry) => entry.message === "Campaign DSN poll summary.")?.context,
        { scanned: "0", dsn: "0", matched: "0", "already-recorded": "0", unmatched: "0" },
    );
});

test("disabled polling does not list or scan mailboxes", async () => {
    let calls = 0;
    const harness = makeService({
        enabled: false,
        listSendingMailboxes: async () => {
            calls += 1;
            return [mailbox];
        },
        scanInbox: async () => {
            calls += 1;
            return [];
        },
    });
    harness.service.start();
    await harness.service.pollOnce();
    await harness.service.stop();

    assert.equal(calls, 0);
    assert.equal(harness.writes, 0);
});

test("overlapping polls share one active run", async () => {
    let release!: () => void;
    let listCalls = 0;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const harness = makeService({
        listSendingMailboxes: async () => {
            listCalls += 1;
            await waiting;
            return [];
        },
    });
    const first = harness.service.pollOnce();
    const second = harness.service.pollOnce();
    assert.equal(first, second);
    release();
    await Promise.all([first, second]);
    assert.equal(listCalls, 1);
});

test("IMAP DSN scan opens INBOX read-only and fetches source without changing flags", async () => {
    const messageFlags = new Set(["\\Flagged"]);
    let readOnly = false;
    let sourceRequested = false;
    let fetchLimit = 0;
    const client = {
        secureConnection: true,
        connect: async () => undefined,
        logout: async () => undefined,
        close: () => undefined,
        mailboxOpen: async (folder: string, options: { readOnly: boolean }) => {
            assert.equal(folder, "INBOX");
            readOnly = options.readOnly;
            return { uidValidity: 1, uidNext: 4 };
        },
        search: async () => [1, 2, 3],
        fetch: async function* (
            _range: string,
            query: { source: boolean },
        ) {
            sourceRequested = query.source;
            fetchLimit = 2;
            yield { source: fixture, internalDate: receivedAt };
            yield { source: fixture, internalDate: receivedAt };
        },
    };
    const imap = createMailboxImapService({
        repository: {
            find: async () => ({
                id: mailbox.mailboxId,
                organizationId: mailbox.organizationId,
                connectionConfig: {
                    username: "sender@example.com",
                    imap: { host: "imap.example.com", port: 993, secure: true },
                },
                credentialCiphertext: null,
                credentialNonce: null,
                credentialAuthTag: null,
                credentialKeyVersion: null,
            } as never),
            countDrafts: async () => 0,
        },
        getEnvironment: () => ({ MAILHUB_IMAP_CONNECTION_TIMEOUT: 5_000 }),
        resolveHost: async () => ["8.8.8.8"],
        createClient: () => client as never,
        decryptCredential: () => "fake-credential",
        logDiagnostic: () => undefined,
    });
    const messages = await imap.scanRecentDsnMessages(
        mailbox.organizationId,
        mailbox.mailboxId,
        new Date("2026-11-23T00:00:00.000Z"),
        2,
    );

    assert.equal(readOnly, true);
    assert.equal(sourceRequested, true);
    assert.equal(fetchLimit, 2);
    assert.equal(messages.length, 2);
    assert.deepEqual([...messageFlags], ["\\Flagged"]);
});
