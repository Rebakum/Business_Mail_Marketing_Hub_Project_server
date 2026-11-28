import assert from "node:assert/strict";
import { test } from "node:test";
import {
    bounceEventFingerprint,
    correlateBounceRecipient,
    parseBounceDsn,
    sanitizeBounceDiagnostic,
} from "../src/app/module/mailHub/bounceTracking";

function dsn(options: {
    recipient?: string;
    status?: string;
    diagnostic?: string;
    action?: string;
    messageId?: string;
    eventId?: string;
    remoteMta?: string;
} = {}): string {
    const recipient = options.recipient ?? "missing@example.invalid";
    const status = options.status ?? "5.1.1";
    const diagnostic = options.diagnostic ?? "550 5.1.1 The email account does not exist.";
    const action = options.action ?? "failed";
    const messageId = options.messageId ?? "<campaign-123@mailhub.example>";
    const eventId = options.eventId ? `X-Provider-Event-ID: ${options.eventId}\r\n` : "";
    return [
        "From: Mail Delivery System <mailer-daemon@example.invalid>",
        `Message-ID: <dsn-${messageId.replace(/[<>]/g, "")}@example.invalid>`,
        `Original-Message-ID: ${messageId}`,
        eventId.trimEnd(),
        "MIME-Version: 1.0",
        "Content-Type: multipart/report; report-type=delivery-status; boundary=\"dsn-boundary\"",
        "",
        "--dsn-boundary",
        "Content-Type: text/plain",
        "",
        "Mail delivery failed.",
        "--dsn-boundary",
        "Content-Type: message/delivery-status",
        "",
        "Reporting-MTA: dns; relay1.stackmail.com",
        ...(options.remoteMta ? [`Remote-MTA: dns; ${options.remoteMta}`] : []),
        "",
        `Original-Recipient: rfc822; ${recipient}`,
        `Final-Recipient: rfc822; ${recipient}`,
        `Action: ${action}`,
        `Status: ${status}`,
        `Diagnostic-Code: smtp; ${diagnostic}`,
        "",
        "--dsn-boundary--",
        "",
    ].filter((line) => line !== undefined).join("\r\n");
}

test("hard bounce 550 5.1.1 is classified and sanitized", () => {
    const parsed = parseBounceDsn(dsn());
    assert.equal(parsed.valid, true);
    assert.equal(parsed.recipients.length, 1);
    const recipient = parsed.recipients[0];
    assert.equal(recipient.bounceType, "HARD_BOUNCE");
    assert.equal(recipient.retryable, false);
    assert.equal(recipient.smtpCode, 550);
    assert.equal(recipient.enhancedStatus, "5.1.1");
    assert.equal(recipient.remoteMta, null);
    assert.match(sanitizeBounceDiagnostic(recipient.diagnosticCode) ?? "", /550/);
});

test("soft bounce 4xx is retryable", () => {
    const parsed = parseBounceDsn(dsn({
        status: "4.2.0",
        diagnostic: "450 4.2.0 Mailbox temporarily unavailable",
    }));
    assert.equal(parsed.recipients[0].bounceType, "SOFT_BOUNCE");
    assert.equal(parsed.recipients[0].retryable, true);
    assert.equal(parsed.recipients[0].smtpCode, 450);
});

test("mailbox full is retryable for enhanced status 4.2.2", () => {
    const parsed = parseBounceDsn(dsn({
        status: "4.2.2",
        diagnostic: "452 4.2.2 Mailbox storage quota exceeded",
    }));
    assert.equal(parsed.recipients[0].bounceType, "SOFT_BOUNCE");
    assert.equal(parsed.recipients[0].retryable, true);
});

test("invalid domain and policy rejection are hard bounces", () => {
    const invalidDomain = parseBounceDsn(dsn({
        status: "5.1.2",
        diagnostic: "550 5.1.2 Domain not found",
    }));
    const policy = parseBounceDsn(dsn({
        recipient: "blocked@example.invalid",
        status: "5.7.1",
        diagnostic: "550 5.7.1 Message rejected due to sender policy",
    }));
    assert.equal(invalidDomain.recipients[0].bounceType, "HARD_BOUNCE");
    assert.equal(invalidDomain.recipients[0].retryable, false);
    assert.equal(policy.recipients[0].bounceType, "HARD_BOUNCE");
    assert.equal(policy.recipients[0].retryable, false);
});

test("malformed DSN is rejected safely", () => {
    const parsed = parseBounceDsn("From: sender@example.invalid\r\nSubject: not a DSN\r\n\r\nHello");
    assert.equal(parsed.valid, false);
    assert.equal(parsed.recipients.length, 0);
    assert.match(parsed.malformedReason ?? "", /Malformed/);
});

test("unknown recipient is not correlated", () => {
    const dsnResult = parseBounceDsn(dsn({ recipient: "unknown@example.invalid" }));
    const result = correlateBounceRecipient(dsnResult, [{
        organizationId: "org-1",
        campaignId: "campaign-1",
        recipientId: "recipient-1",
        email: "known@example.invalid",
        providerMessageId: "<campaign-123@mailhub.example>",
        submittedAt: new Date(),
    }]);
    assert.equal(result.matched, false);
    assert.equal(result.ambiguous, false);
});

test("duplicate notifications produce the same event fingerprint", () => {
    const first = parseBounceDsn(dsn({ eventId: "event-123" }));
    const second = parseBounceDsn(dsn({ eventId: "event-123" }));
    const firstKey = bounceEventFingerprint(first, first.recipients[0]);
    const secondKey = bounceEventFingerprint(second, second.recipients[0]);
    assert.equal(firstKey, secondKey);
});

test("same recipient in different campaigns requires the original message ID", () => {
    const dsnResult = parseBounceDsn(dsn({
        recipient: "same@example.invalid",
        messageId: "<campaign-two@mailhub.example>",
    }));
    const candidates = [
        {
            organizationId: "org-1",
            campaignId: "campaign-one",
            recipientId: "recipient-one",
            email: "same@example.invalid",
            providerMessageId: "<campaign-one@mailhub.example>",
            submittedAt: new Date("2026-11-20T00:00:00Z"),
        },
        {
            organizationId: "org-1",
            campaignId: "campaign-two",
            recipientId: "recipient-two",
            email: "same@example.invalid",
            providerMessageId: "<campaign-two@mailhub.example>",
            submittedAt: new Date("2026-11-21T00:00:00Z"),
        },
    ];
    const result = correlateBounceRecipient(dsnResult, candidates);
    assert.equal(result.matched, true);
    assert.equal(result.candidate?.campaignId, "campaign-two");
});

test("ambiguous missing Message-ID is not associated", () => {
    const dsnResult = parseBounceDsn(dsn({ recipient: "same@example.invalid" }));
    dsnResult.messageId = null;
    const candidates = [
        {
            organizationId: "org-1",
            campaignId: "campaign-one",
            recipientId: "recipient-one",
            email: "same@example.invalid",
            providerMessageId: null,
            submittedAt: new Date("2026-11-20T00:00:00Z"),
        },
        {
            organizationId: "org-1",
            campaignId: "campaign-two",
            recipientId: "recipient-two",
            email: "same@example.invalid",
            providerMessageId: null,
            submittedAt: new Date("2026-11-21T00:00:00Z"),
        },
    ];
    const result = correlateBounceRecipient(dsnResult, candidates);
    assert.equal(result.ambiguous, true);
});

test("a hard bounce is not retryable and a soft bounce is retryable", () => {
    const hard = parseBounceDsn(dsn({ status: "5.1.1", diagnostic: "550 5.1.1 no such mailbox" }));
    const soft = parseBounceDsn(dsn({ status: "4.2.0", diagnostic: "450 4.2.0 try again later" }));
    assert.equal(hard.recipients[0].retryable, false);
    assert.equal(soft.recipients[0].retryable, true);
});

test("bounce diagnostic removes addresses and credentials", () => {
    const diagnostic = "smtp://user:secret@example.invalid 550 recipient=person@example.invalid";
    const safe = sanitizeBounceDiagnostic(diagnostic);
    assert.equal(safe?.includes("secret"), false);
    assert.equal(safe?.includes("person@"), false);
    assert.equal(safe?.includes("[address]"), true);
});
