import assert from "node:assert/strict";
import { test } from "node:test";
import nodemailer from "nodemailer";
import type { SendMailOptions } from "nodemailer";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createMailboxEmailService } from "../src/app/module/mailHub/mailbox.email.service";
import { sendEmailSchema } from "../src/app/module/mailHub/mailbox.validation";
import {
    createCampaignTrackingService,
    deriveCampaignTrackingToken,
} from "../src/app/module/mailHub/campaignTracking.service";
import { renderCampaignEmail } from "../src/app/module/mailHub/mailMarketing.service";

const organizationId = "00000000-0000-4000-8000-000000000001";
const otherOrganizationId = "00000000-0000-4000-8000-000000000002";
const mailboxId = "00000000-0000-4000-8000-000000000003";
const secret = "synthetic-mailbox-password";

const sourceMessage = {
    subject: "Quarterly update",
    from: '"Sender" <sender@example.invalid>',
    fromAddresses: ["sender@example.invalid"],
    toAddresses: ["support@example.invalid", "colleague@example.invalid"],
    ccAddresses: ["team@example.invalid"],
    replyToAddresses: [],
    receivedAt: new Date("2026-11-10T10:00:00.000Z"),
    text: "Original message text",
    html: "<p>Original message text</p>",
    messageId: "<source@example.invalid>",
    references: ["<older@example.invalid>"],
    attachments: [{
        index: 0,
        filename: "report.pdf",
        contentType: "application/pdf",
        size: 12,
    }],
};

function createFixture(options: {
    nodeEnv?: string;
    verifyError?: unknown;
    sendError?: unknown;
    organization?: string;
    imapEnabled?: boolean;
    smtpHost?: string;
    smtpPort?: number;
    smtpSecure?: boolean;
    rebindAddresses?: string[];
    timeout?: string;
    verifyHangs?: boolean;
    resolvedAddresses?: string[];
    resolveError?: unknown;
    saveToSent?: boolean;
    appendResult?: boolean | null;
    appendError?: unknown;
    rawBuildError?: unknown;
    sendResult?: {
        accepted: unknown[];
        rejected: unknown[];
        messageId?: string;
        rejectedErrors?: Array<{ recipient?: string; responseCode?: number }>;
    };
    sourceAttachments?: Array<{
        index: number;
        filename: string;
        contentType: string;
        size: number;
        contentId?: string | null;
        contentDisposition?: string;
    }>;
    downloadedAttachment?: {
        filename: string;
        contentType: string;
        content: Buffer;
        contentId?: string;
        contentDisposition?: string;
    };
} = {}) {
    const calls: {
        scopedIds: Array<[string, string]>;
        transportOptions: Array<{
            host: string;
            port: number;
            secure: boolean;
            requireTLS: boolean;
            auth: { user: string; pass: string };
            tls: { servername: string; rejectUnauthorized: true };
            connectionTimeout: number;
            greetingTimeout: number;
            socketTimeout: number;
            logger: false;
            debug: false;
        }>;
        messages: SendMailOptions[];
        closed: number;
        decryptCount: number;
        attachmentReads: number[];
        appendedMessages: Array<[string, string, Buffer]>;
        rawBuilds: SendMailOptions[];
        sentCopyDiagnostics: Array<{ category: string; connectionStage: string }>;
        verificationOutcomes: Array<{ connected: boolean; authenticationFailed?: boolean }>;
        diagnostics: Array<{
            category: string;
            mailboxId: string;
            connectionStage: string;
        }>;
        resolveCalls: string[];
    } = {
        scopedIds: [],
        transportOptions: [],
        messages: [],
        closed: 0,
        decryptCount: 0,
        attachmentReads: [],
        appendedMessages: [],
        rawBuilds: [],
        sentCopyDiagnostics: [],
        verificationOutcomes: [],
        diagnostics: [],
        resolveCalls: [],
    };

    const service = createMailboxEmailService({
        repository: {
            async find(organization, requestedMailboxId) {
                calls.scopedIds.push([organization, requestedMailboxId]);
                if (organization !== (options.organization ?? organizationId) || requestedMailboxId !== mailboxId) {
                    return null;
                }
                return {
                    id: mailboxId,
                    organizationId: organization,
                    provider: "Custom / Other",
                    email: "support@example.invalid",
                    connectionConfig: {
                        username: "support@example.invalid",
                        ...(options.saveToSent === undefined ? {} : { saveToSent: options.saveToSent }),
                        ...(options.imapEnabled === false ? {} : {
                            imap: {
                                host: "imap.example.invalid",
                                port: 993,
                                secure: true,
                            },
                        }),
                        smtp: {
                            host: options.smtpHost ?? "smtp.example.invalid",
                            port: options.smtpPort ?? 465,
                            secure: options.smtpSecure ?? true,
                        },
                    },
                                credentialCiphertext: Buffer.from("encrypted"),
                    credentialNonce: Buffer.alloc(12),
                    credentialAuthTag: Buffer.alloc(16),
                    credentialKeyVersion: "v1",
                };
            },
        },
        recordVerification: async (_organization, _requestedMailbox, outcome) => {
            calls.verificationOutcomes.push(outcome);
        },
        getEnvironment: () => ({
            NODE_ENV: options.nodeEnv,
            MAILHUB_SMTP_CONNECTION_TIMEOUT: options.timeout ?? "30000",
        }),
        logDiagnostic: (diagnostic) => calls.diagnostics.push(diagnostic),
        logSentCopyFailure: (diagnostic) => calls.sentCopyDiagnostics.push(diagnostic),
        resolveHost: async (host) => {
            calls.resolveCalls.push(host);
            if (options.resolveError) throw options.resolveError;
            if (options.rebindAddresses) {
                const address = options.rebindAddresses[calls.resolveCalls.length - 1];
                return address ? [address] : [];
            }
            return options.resolvedAddresses ?? ["93.184.216.34"];
        },
        buildRawMessage: async (mail) => {
            calls.rawBuilds.push(mail);
            if (options.rawBuildError) throw options.rawBuildError;
            return Buffer.from("From: support@example.invalid\r\nSubject: exact sent message\r\n\r\nmessage body\r\n");
        },
        createTransport(transportOptions) {
            calls.transportOptions.push(transportOptions);
            return {
                async verify() {
                    if (options.verifyHangs) return new Promise<boolean>(() => {});
                    if (options.verifyError) throw options.verifyError;
                    return true;
                },
                async sendMail(mail) {
                    calls.messages.push(mail);
                    if (options.sendError) throw options.sendError;
                    if (options.sendResult) {
                        return {
                            messageId: options.sendResult.messageId ?? "<sent@example.invalid>",
                            ...options.sendResult,
                        };
                    }
                    const recipientAddresses = (recipients: SendMailOptions["to"]): string[] => {
                        if (!recipients) return [];
                        const values = Array.isArray(recipients) ? recipients : [recipients];
                        return values.flatMap((recipient) => {
                            if (typeof recipient === "string") return [recipient];
                            if (recipient && typeof recipient === "object" && "address" in recipient) {
                                return [String(recipient.address)];
                            }
                            return [];
                        });
                    };
                    return {
                        messageId: "<sent@example.invalid>",
                        accepted: [
                            ...recipientAddresses(mail.to),
                            ...recipientAddresses(mail.cc),
                            ...recipientAddresses(mail.bcc),
                        ],
                        rejected: [],
                    };
                },
                close() {
                    calls.closed += 1;
                },
            };
        },
        decryptCredential() {
            calls.decryptCount += 1;
            return secret;
        },
        imap: {
            async appendSentMessage(organization, requestedMailboxId, rawMessage) {
                calls.appendedMessages.push([organization, requestedMailboxId, rawMessage]);
                if (options.appendError) throw options.appendError;
                return options.appendResult === undefined ? true : options.appendResult;
            },
            async getMessage() {
                return {
                    ...sourceMessage,
                    attachments: options.sourceAttachments ?? sourceMessage.attachments,
                };
            },
            async getMessageAttachment(_organization, _mailbox, _folder, _uid, index) {
                calls.attachmentReads.push(index);
                return {
                    filename: options.downloadedAttachment?.filename ?? "report.pdf",
                    contentType: options.downloadedAttachment?.contentType ?? "application/pdf",
                    content: options.downloadedAttachment?.content ?? Buffer.from("%PDF-test-data"),
                    size: options.downloadedAttachment?.content.length ?? 14,
                    ...(options.downloadedAttachment?.contentId
                        ? { contentId: options.downloadedAttachment.contentId }
                        : {}),
                    ...(options.downloadedAttachment?.contentDisposition
                        ? { contentDisposition: options.downloadedAttachment.contentDisposition }
                        : {}),
                };
            },
        },
    });

    return { service, calls };
}

test("development SMTP sends do not use a hardcoded recipient allowlist", async () => {
    const fixture = createFixture({ nodeEnv: "development" });
    await fixture.service.send(organizationId, mailboxId, {
        mode: "new",
        to: ["outside@example.invalid"],
        subject: "Mock development recipient",
        text: "Allowed in the development mock environment.",
    });
    assert.equal(fixture.calls.messages.length, 1);
});

test("SMTP verification and sending use the encrypted mailbox credential without returning it", async () => {
    const { service, calls } = createFixture();

    assert.deepEqual(await service.verifyConnection(organizationId, mailboxId), { connected: true });
    assert.deepEqual(calls.verificationOutcomes, [{ connected: true }]);
    const result = await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        to: ["first@example.invalid", "second@example.invalid"],
        cc: ["copy@example.invalid"],
        bcc: ["hidden@example.invalid"],
        subject: "A safe subject",
        text: "Plain content",
        html: "<p>HTML content</p><script>unsafe()</script>",
        marketingUnsubscribeUrl: "https://mail.example.invalid/api/v1/mail-hub/unsubscribe?token=opaque",
        attachments: [{
            filename: "..\\private\\report.pdf",
            contentType: "application/pdf",
            contentBase64: Buffer.from("%PDF-test-data").toString("base64"),
        }],
    }));

    assert.equal(result.messageId, "<sent@example.invalid>");
    assert.equal(result.acceptedCount, 4);
    assert.equal(result.rejectedCount, 0);
    assert.equal(result.sentCopySaved, true);
    assert.deepEqual(result.acceptedRecipients, [
        "first@example.invalid",
        "second@example.invalid",
        "copy@example.invalid",
        "hidden@example.invalid",
    ]);
    assert.deepEqual(result.rejectedRecipients, []);
    assert.deepEqual(calls.messages[0].to, ["first@example.invalid", "second@example.invalid"]);
    assert.deepEqual(calls.messages[0].cc, ["copy@example.invalid"]);
    assert.deepEqual(calls.messages[0].bcc, ["hidden@example.invalid"]);
    assert.equal(calls.messages[0].from, "support@example.invalid");
    assert.match(String(calls.messages[0].messageId), /^<[\da-f]{32}@example\.invalid>$/);
    assert.ok(calls.messages[0].date instanceof Date);
    assert.equal(calls.messages[0].xMailer, false);
    assert.equal(calls.messages[0].replyTo, undefined);
    assert.equal(calls.messages[0].text, "Plain content\n\nThis email was sent by support@example.invalid.");
    assert.match(String(calls.messages[0].html), /This email was sent by support@example\.invalid\./);
    assert.deepEqual(calls.messages[0].headers, {
        "List-Unsubscribe": "<https://mail.example.invalid/api/v1/mail-hub/unsubscribe?token=opaque>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    assert.equal(calls.messages[0].attachments?.[0].filename, "report.pdf");
    assert.deepEqual(calls.messages[0].raw, calls.appendedMessages[0]?.[2]);
    assert.equal(calls.appendedMessages[0]?.[0], organizationId);
    assert.equal(calls.appendedMessages[0]?.[1], mailboxId);
    assert.equal(calls.rawBuilds[0]?.attachments?.length, 1);
    assert.doesNotMatch(String(calls.messages[0].html), /<script/i);
    assert.equal(calls.transportOptions[0].auth.pass, secret);
    assert.equal(calls.transportOptions[0].logger, false);
    assert.equal(calls.closed, 2);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-mailbox-password|encrypted/);
});

test("campaign tracking HTML reaches mock SMTP while remote images stay blocked and text stays separate", async () => {
    const trackingOrigin = "https://test-api.example.invalid";
    const recipientId = "synthetic-tracking-recipient";
    const trackingSecret = "ab".repeat(32);
    const unsubscribeUrl = "https://web.example.invalid/unsubscribe?token=synthetic";
    const staleToken = deriveCampaignTrackingToken(organizationId, "stale-recipient", trackingSecret);
    const tracking = createCampaignTrackingService({
        async ensureRecipientTokenHash() {
            return true;
        },
        async upsertCampaignLink(orgId, campaignId) {
            return { organizationId: orgId, campaignId, linkRef: "synthetic-link-ref" };
        },
        async findRecipientByTokenHash() {
            return null;
        },
        async findCampaignLink() {
            return null;
        },
        async recordEvent() {},
    }, () => trackingSecret);
    const rendered = renderCampaignEmail({
        subject: "Synthetic tracking payload",
        bodyHtml: [
            "<html><body>",
            "<p>HTML_ONLY_BODY {{firstName}}</p>",
            '<a href="https://destination.example.invalid/path">Destination</a>',
            `<a href="${unsubscribeUrl}">Unsubscribe</a>`,
            '<img src="https://images.example.invalid/ordinary.png" alt="Remote image">',
            `<img src="https://attacker.example.invalid/api/v1/mail-hub/t/o/${staleToken}" alt="Unexpected host">`,
            '<img src="https://test-api.example.invalid/api/v1/mail-hub/t/o/not-a-token" alt="Unexpected token path">',
            `<img src="http://test-api.example.invalid/api/v1/mail-hub/t/o/${staleToken}" alt="Insecure protocol">`,
            `<img src="${trackingOrigin}/api/v1/mail-hub/t/o/${staleToken}" width="1" height="1" alt="">`,
            "</body></html>",
        ].join(""),
        bodyText: "TEXT_ONLY_BODY {{firstName}}",
    }, null, { email: "synthetic@example.invalid", firstName: "Ada" }, unsubscribeUrl);
    const tracked = await tracking.prepareEmail({
        organizationId,
        campaignId: "synthetic-campaign",
        recipientId,
        html: rendered.html,
        unsubscribeUrls: [unsubscribeUrl],
        trackingOrigin,
    });
    const expectedToken = deriveCampaignTrackingToken(organizationId, recipientId, trackingSecret);
    const expectedPixelUrl = `${trackingOrigin}/api/v1/mail-hub/t/o/${expectedToken}`;
    assert.equal(tracked.html.includes(expectedPixelUrl), true);
    const fixture = createFixture({ saveToSent: false });
    await fixture.service.send(organizationId, mailboxId, sendEmailSchema.parse({
        mode: "new",
        to: ["synthetic@example.invalid"],
        subject: rendered.subject,
        html: tracked.html,
        text: rendered.text,
        marketingUnsubscribeUrl: unsubscribeUrl,
        attachments: [],
    }), { saveToSent: false });

    const smtpMail = fixture.calls.messages[0];
    assert.ok(smtpMail);
    const smtpHtml = String(smtpMail.html);
    const smtpText = String(smtpMail.text);
    const openPixelCount = (smtpHtml.match(/<img\b[^>]*\/api\/v1\/mail-hub\/t\/o\//gi) ?? []).length;

    assert.equal(openPixelCount, 1);
    assert.equal(smtpHtml.includes(expectedPixelUrl), true, "SMTP HTML should retain the recipient-specific open pixel.");
    assert.equal(smtpHtml.includes(staleToken), false, "SMTP HTML should not retain a stale pixel token.");
    assert.equal(smtpHtml.includes("https://images.example.invalid/ordinary.png"), false);
    assert.equal(smtpHtml.includes("attacker.example.invalid"), false);
    assert.equal(smtpHtml.includes("/t/o/not-a-token"), false);
    assert.equal(smtpHtml.includes("http://test-api.example.invalid/api/v1/mail-hub/t/o/"), false);
    assert.equal(smtpHtml.includes("HTML_ONLY_BODY Ada"), true);
    assert.equal(smtpHtml.includes("TEXT_ONLY_BODY"), false);
    assert.equal(smtpText.includes("TEXT_ONLY_BODY Ada"), true);
    assert.equal(smtpText.includes("HTML_ONLY_BODY"), false);
    assert.equal(smtpHtml.includes(unsubscribeUrl), true);
    assert.match(smtpHtml, /href="https:\/\/test-api\.example\.invalid\/api\/v1\/mail-hub\/t\/c\//);

    const streamTransport = nodemailer.createTransport({
        streamTransport: true,
        buffer: true,
        newline: "windows",
    });
    try {
        const serialized = await streamTransport.sendMail(smtpMail);
        assert.ok(Buffer.isBuffer(serialized.message));
        const rawMessage = serialized.message.toString("utf8");
        assert.match(rawMessage, /Content-Type: multipart\/alternative/i);
        assert.match(rawMessage, /Content-Type: text\/plain/i);
        assert.match(rawMessage, /Content-Type: text\/html/i);
    } finally {
        streamTransport.close();
    }
});

test("regular SMTP sends save the exact serialized message and tolerate Sent append failures", async () => {
    const appendFailure = new Error(`${secret} Private message body`);
    const { service, calls } = createFixture({ appendError: appendFailure });
    const result = await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Private subject",
        text: "Private message body",
        attachments: [{
            filename: "report.pdf",
            contentType: "application/pdf",
            contentBase64: Buffer.from("%PDF-test-data").toString("base64"),
        }],
    }));

    assert.equal(result.acceptedCount, 1);
    assert.equal(result.sentCopySaved, false);
    assert.equal(calls.messages.length, 1);
    assert.equal(calls.messages[0]?.text, "Private message body");
    assert.match(String(calls.messages[0]?.html), /Private message body/);
    assert.equal(calls.messages[0]?.xMailer, false);
    assert.equal(calls.appendedMessages.length, 1);
    assert.deepEqual(calls.messages[0]?.raw, calls.appendedMessages[0]?.[2]);
    assert.deepEqual(calls.sentCopyDiagnostics, [{
        category: "sent_copy",
        connectionStage: "imap_append",
    }]);
    assert.doesNotMatch(JSON.stringify(calls.sentCopyDiagnostics), /synthetic-mailbox-password|Private message body|Private subject/);
});

test("disabled Sent-folder saving, campaign sends, and test sends skip Sent-copy work", async () => {
    for (const configuration of [
        { saveToSent: false },
    ]) {
        const { service, calls } = createFixture(configuration);
        const result = await service.send(organizationId, mailboxId, sendEmailSchema.parse({
            to: ["recipient@example.invalid"],
            subject: "Regular message",
            text: "Body",
        }));
        assert.equal(result.sentCopySaved, undefined);
        assert.equal(calls.rawBuilds.length, 0);
        assert.equal(calls.appendedMessages.length, 0);
    }

    const { service, calls } = createFixture();
    await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Campaign or test",
        text: "Body",
    }), { saveToSent: false });
    assert.equal(calls.rawBuilds.length, 0);
    assert.equal(calls.appendedMessages.length, 0);
});

test("raw-message generation failure does not block SMTP submission", async () => {
    const { service, calls } = createFixture({ rawBuildError: new Error(`${secret} content`) });
    const result = await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Message",
        text: "Body",
    }));
    assert.equal(result.acceptedCount, 1);
    assert.equal(result.sentCopySaved, false);
    assert.equal(calls.messages.length, 1);
    assert.equal(calls.appendedMessages.length, 0);
    assert.deepEqual(calls.sentCopyDiagnostics, [{
        category: "sent_copy",
        connectionStage: "message_generation",
    }]);
});

test("SMTP normalizes a trailing dot and verifies any saved public hostname", async () => {
    const { service, calls } = createFixture({
        smtpHost: "SMTP.GMAIL.COM.",
    });

    assert.deepEqual(await service.verifyConnection(organizationId, mailboxId), { connected: true });
    assert.deepEqual(calls.verificationOutcomes, [{ connected: true }]);
    assert.deepEqual(calls.diagnostics, []);
    assert.equal(calls.transportOptions[0].host, "93.184.216.34");
    assert.equal(calls.transportOptions[0].tls.servername, "smtp.gmail.com");
    assert.equal(calls.transportOptions[0].tls.rejectUnauthorized, true);
});

test("SMTP permits a dynamic custom host while pinning DNS and preserving TLS hostname verification", async () => {
    const { service, calls } = createFixture({
        smtpHost: "smtp.custom-cpanel.example",
        rebindAddresses: ["93.184.216.34", "127.0.0.1"],
    });
    await service.verifyConnection(organizationId, mailboxId);
    assert.deepEqual(calls.resolveCalls, ["smtp.custom-cpanel.example"]);
    assert.equal(calls.transportOptions[0].host, "93.184.216.34");
    assert.equal(calls.transportOptions[0].tls.servername, "smtp.custom-cpanel.example");
});

test("SMTP port 587 requires STARTTLS", async () => {
    const { service, calls } = createFixture({
        smtpHost: "smtp.stackmail.com",
        smtpPort: 587,
        smtpSecure: false,
    });
    await service.verifyConnection(organizationId, mailboxId);
    assert.equal(calls.transportOptions[0].port, 587);
    assert.equal(calls.transportOptions[0].secure, false);
    assert.equal(calls.transportOptions[0].requireTLS, true);
});

test("SMTP rejects mixed public/private DNS answers and sanitizes DNS failures", async () => {
    const mixed = createFixture({
        resolvedAddresses: ["93.184.216.34", "169.254.169.254"],
    });
    await assert.rejects(
        () => mixed.service.verifyConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError && error.statusCode === 403,
    );
    assert.equal(mixed.calls.transportOptions.length, 0);

    const dnsFailure = createFixture({
        resolveError: new Error("resolver leaked private answer"),
    });
    await assert.rejects(
        () => dnsFailure.service.verifyConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.message === "SMTP server DNS lookup failed." &&
            !error.message.includes("private answer"),
    );
    assert.equal(dnsFailure.calls.diagnostics[0]?.category, "dns_failure");
    assert.doesNotMatch(JSON.stringify(dnsFailure.calls.diagnostics), /resolver leaked/);
});

test("SMTP TLS failures and timeouts are categorized without exposing transport details", async () => {
    const tlsFailure = createFixture({
        verifyError: Object.assign(new Error("certificate and internal IP"), {
            code: "ERR_TLS_CERT_ALTNAME_INVALID",
        }),
    });
    await assert.rejects(
        () => tlsFailure.service.verifyConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.message === "SMTP TLS certificate verification failed." &&
            !error.message.includes("internal IP"),
    );
    assert.equal(tlsFailure.calls.diagnostics[0]?.category, "tls_certificate");

    const timeout = createFixture({ timeout: "1000", verifyHangs: true });
    await assert.rejects(
        () => timeout.service.verifyConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 504 &&
            error.message === "SMTP server connection timed out.",
    );
    assert.equal(timeout.calls.diagnostics[0]?.category, "timeout");
    assert.equal(timeout.calls.closed, 1);
});

test("invalid SMTP port and TLS mode are rejected before credential decryption", async () => {
    const { service, calls } = createFixture({ smtpPort: 25 });
    await assert.rejects(
        () => service.verifyConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 409 &&
            error.message === "SMTP must use port 465 with implicit TLS or port 587 with STARTTLS.",
    );
    assert.equal(calls.decryptCount, 0);
});

test("SMTP-only mailboxes send without attempting IMAP Sent-folder append", async () => {
    const { service, calls } = createFixture({ imapEnabled: false });
    const result = await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        to: ["synthetic@example.invalid"],
        subject: "SMTP-only test",
        text: "Mocked send",
    }));

    assert.equal(result.acceptedCount, 1);
    assert.equal(result.sentCopySaved, undefined);
    assert.equal(calls.rawBuilds.length, 0);
    assert.equal(calls.appendedMessages.length, 0);
});

test("SMTP authentication and delivery errors do not expose credentials or message content", async () => {
    const passwordError = Object.assign(new Error(`${secret}: sensitive body`), { code: "EAUTH" });
    const failedVerify = createFixture({ verifyError: passwordError });
    await assert.rejects(
        () => failedVerify.service.verifyConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 502 &&
            /SMTP authentication failed/.test(error.message) &&
            error.cause === passwordError &&
            !error.message.includes(secret) &&
            !error.message.includes("sensitive body"),
    );
    assert.equal(failedVerify.calls.diagnostics[0]?.category, "login_failed");
    assert.doesNotMatch(JSON.stringify(failedVerify.calls.diagnostics), /synthetic-mailbox-password|sensitive body/);

    const failedSend = createFixture({ sendError: passwordError });
    await assert.rejects(
        () => failedSend.service.send(organizationId, mailboxId, sendEmailSchema.parse({
            to: ["recipient@example.invalid"],
            subject: "Private subject",
            text: "Private message body",
        })),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 502 &&
            !error.message.includes(secret) &&
            !error.message.includes("Private message body"),
    );
    assert.equal(failedSend.calls.diagnostics[0]?.category, "login_failed");
    assert.doesNotMatch(JSON.stringify(failedSend.calls.diagnostics), /synthetic-mailbox-password|sensitive body/);
    assert.equal(failedVerify.calls.closed, 1);
    assert.equal(failedSend.calls.closed, 1);
});

test("reply and reply-all preserve thread headers and derive scoped recipients", async () => {
    const { service, calls } = createFixture();
    await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        mode: "reply",
        folder: "INBOX",
        uid: 42,
        text: "Thanks",
    }));
    const reply = calls.messages[0];
    assert.deepEqual(reply.to, ["sender@example.invalid"]);
    assert.equal(reply.subject, "Re: Quarterly update");
    assert.equal(reply.inReplyTo, "<source@example.invalid>");
    assert.deepEqual(reply.references, ["<older@example.invalid>", "<source@example.invalid>"]);
    assert.ok(reply.date instanceof Date);
    assert.match(String(reply.messageId), /^<[\da-f]{32}@example\.invalid>$/);
    assert.equal(reply.xMailer, false);
    assert.match(String(reply.text), /Original message text/);
    assert.match(String(reply.text), /Thanks/);
    assert.match(String(reply.html), /Thanks/);
    assert.doesNotMatch(String(reply.text), /^\s/);
    assert.doesNotMatch(String(reply.html), /^<p>\s*<\/p>/i);

    await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        mode: "reply-all",
        folder: "INBOX",
        uid: 42,
        text: "Replying all",
    }));
    assert.deepEqual(calls.messages[1].to, ["sender@example.invalid", "colleague@example.invalid"]);
    assert.deepEqual(calls.messages[1].cc, ["team@example.invalid"]);
});

test("empty reply content has no leading blank text or HTML paragraph", async () => {
    const { service, calls } = createFixture();
    await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        mode: "reply",
        folder: "INBOX",
        uid: 42,
    }));

    assert.doesNotMatch(String(calls.messages[0]?.text), /^\s/);
    assert.doesNotMatch(String(calls.messages[0]?.html), /^<p>\s*<\/p>/i);
    assert.match(String(calls.messages[0]?.text), /^On /);
    assert.match(String(calls.messages[0]?.html), /^<blockquote>/);
});

test("forward preserves original content and attachments with source threading headers", async () => {
    const { service, calls } = createFixture();
    await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        mode: "forward",
        folder: "INBOX",
        uid: 42,
        to: ["forward@example.invalid"],
        text: "Please see below",
    }));

    const forward = calls.messages[0];
    assert.deepEqual(forward.to, ["forward@example.invalid"]);
    assert.equal(forward.subject, "Fwd: Quarterly update");
    assert.equal(forward.inReplyTo, "<source@example.invalid>");
    assert.deepEqual(forward.references, ["<older@example.invalid>", "<source@example.invalid>"]);
    assert.ok(forward.text);
    assert.ok(forward.html);
    assert.deepEqual(calls.attachmentReads, [0]);
    assert.equal(forward.attachments?.[0].filename, "report.pdf");
});

test("HTML-only messages receive a plain-text alternative", async () => {
    const { service, calls } = createFixture();
    await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "HTML only",
        html: "<p>Hello <strong>there</strong></p><script>do not include</script>",
    }));

    assert.equal(calls.messages[0]?.text, "Hello there");
    assert.match(String(calls.messages[0]?.html), /<strong>there<\/strong>/);
    assert.doesNotMatch(String(calls.messages[0]?.text), /do not include/);
});

test("forward preserves inline attachment CID, disposition, MIME type and bytes", async () => {
    const inlineBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const { service, calls } = createFixture({
        sourceAttachments: [{
            index: 0,
            filename: "logo.png",
            contentType: "image/png",
            size: inlineBytes.length,
            contentId: "logo@example.invalid",
            contentDisposition: "inline",
        }],
        downloadedAttachment: {
            filename: "logo.png",
            contentType: "image/png",
            content: inlineBytes,
            contentId: "logo@example.invalid",
            contentDisposition: "inline",
        },
    });

    await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        mode: "forward",
        folder: "INBOX",
        uid: 42,
        to: ["forward@example.invalid"],
    }));

    const attachment = calls.messages[0].attachments?.[0];
    assert.equal(attachment?.filename, "logo.png");
    assert.equal(attachment?.contentType, "image/png");
    assert.equal(attachment?.cid, "logo@example.invalid");
    assert.equal(attachment?.contentDisposition, "inline");
    assert.deepEqual(attachment?.content, inlineBytes);
});

test("SMTP partial recipient rejection returns only safe recipient addresses", async () => {
    const { service } = createFixture({
        sendResult: {
            accepted: ["accepted@example.invalid"],
            rejected: [
                "rejected@example.invalid",
                { address: "second-rejected@example.invalid", response: "private provider diagnostics" },
                { address: "invalid recipient", response: "must not be returned" },
            ],
        },
    });

    test("campaign SMTP uses the persisted Message-ID and reports explicit acceptance", async () => {
        const messageId = "<campaign-1@mailhub.invalid>";
        const { service, calls } = createFixture({
            sendResult: {
                messageId,
                accepted: ["recipient@example.invalid"],
                rejected: [],
            },
        });

        const result = await service.sendCampaign(
            organizationId,
            mailboxId,
            sendEmailSchema.parse({
                to: ["recipient@example.invalid"],
                subject: "Campaign submission",
                text: "Synthetic only",
            }),
            { saveToSent: false, messageId },
        );

        assert.equal(calls.messages[0]?.messageId, messageId);
        assert.equal(result.outcome, "accepted");
        assert.equal(result.messageId, messageId);
        assert.equal(result.acceptedCount, 1);
    });

    test("campaign SMTP keeps empty and contradictory results unknown", async () => {
        const messageId = "<campaign-2@mailhub.invalid>";
        const { service: emptyService } = createFixture({
            sendResult: { messageId, accepted: [], rejected: [] },
        });
        const input = sendEmailSchema.parse({
            to: ["recipient@example.invalid"],
            subject: "Campaign submission",
            text: "Synthetic only",
        });
        const emptyResult = await emptyService.sendCampaign(
            organizationId,
            mailboxId,
            input,
            { saveToSent: false, messageId },
        );
        assert.equal(emptyResult.outcome, "unknown");

        const { service: mixedService } = createFixture({
            sendResult: {
                messageId,
                accepted: ["recipient@example.invalid"],
                rejected: ["recipient@example.invalid"],
            },
        });
        const mixedResult = await mixedService.sendCampaign(
            organizationId,
            mailboxId,
            input,
            { saveToSent: false, messageId },
        );
        assert.equal(mixedResult.outcome, "unknown");
    });

    test("campaign SMTP timeout remains unknown while explicit rejection is preserved", async () => {
        const messageId = "<campaign-3@mailhub.invalid>";
        const input = sendEmailSchema.parse({
            to: ["recipient@example.invalid"],
            subject: "Campaign submission",
            text: "Synthetic only",
        });
        const { service: timeoutService } = createFixture({
            sendError: Object.assign(new Error("socket timed out"), { code: "ETIMEDOUT" }),
        });
        const timeoutResult = await timeoutService.sendCampaign(
            organizationId,
            mailboxId,
            input,
            { saveToSent: false, messageId },
        );
        assert.equal(timeoutResult.outcome, "unknown");

        const { service: ambiguousRejectionService } = createFixture({
            sendError: Object.assign(new Error("550 message rejected"), {
                responseCode: 550,
                response: "550 message rejected",
                command: "DATA",
            }),
        });
        const ambiguousRejection = await ambiguousRejectionService.sendCampaign(
            organizationId,
            mailboxId,
            input,
            { saveToSent: false, messageId },
        );
        assert.equal(ambiguousRejection.outcome, "unknown");
        assert.deepEqual(ambiguousRejection.rejectedRecipients, []);

        const { service: rejectedService } = createFixture({
            sendError: Object.assign(new Error("550 recipient rejected"), {
                responseCode: 550,
                response: "550 recipient rejected",
                command: "RCPT TO",
            }),
        });
        const rejectedResult = await rejectedService.sendCampaign(
            organizationId,
            mailboxId,
            input,
            { saveToSent: false, messageId },
        );
        assert.equal(rejectedResult.outcome, "rejected");
        assert.equal(rejectedResult.providerResponseCode, 550);
    });

    const result = await service.send(organizationId, mailboxId, sendEmailSchema.parse({
        to: [
            "accepted@example.invalid",
            "rejected@example.invalid",
            "second-rejected@example.invalid",
        ],
        subject: "Partial delivery",
        text: "Content",
    }));
    assert.deepEqual(result, {
        messageId: "<sent@example.invalid>",
        acceptedCount: 1,
        rejectedCount: 2,
        acceptedRecipients: ["accepted@example.invalid"],
        rejectedRecipients: ["rejected@example.invalid", "second-rejected@example.invalid"],
        sentCopySaved: true,
    });
    assert.doesNotMatch(JSON.stringify(result), /private provider diagnostics|must not be returned/);
});

test("SMTP refuses cross-organization mailbox access", async () => {
    const { service, calls } = createFixture();
    await assert.rejects(
        () => service.send(otherOrganizationId, mailboxId, sendEmailSchema.parse({
            to: ["recipient@example.invalid"],
            subject: "No access",
            text: "Denied",
        })),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    assert.deepEqual(calls.scopedIds, [[otherOrganizationId, mailboxId]]);
    assert.equal(calls.transportOptions.length, 0);
});

test("attachment MIME, individual size, total size and recipient headers are validated", async () => {
    const { service, calls } = createFixture();
    const invalidType = sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Attachment",
        text: "Body",
        attachments: [{
            filename: "unsafe.html",
            contentType: "text/html",
            contentBase64: Buffer.from("<script>").toString("base64"),
        }],
    });
    await assert.rejects(
        () => service.send(organizationId, mailboxId, invalidType),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );

    const mismatchedMime = sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Attachment",
        text: "Body",
        attachments: [{
            filename: "disguised.txt",
            contentType: "text/plain",
            contentBase64: Buffer.from("%PDF-1.7\nnot text").toString("base64"),
        }],
    });
    await assert.rejects(
        () => service.send(organizationId, mailboxId, mismatchedMime),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 400 &&
            /does not match/i.test(error.message),
    );

    const oversized = sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Attachment",
        text: "Body",
        attachments: [{
            filename: "large.pdf",
            contentType: "application/pdf",
            contentBase64: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"),
        }],
    });
    await assert.rejects(
        () => service.send(organizationId, mailboxId, oversized),
        (error: unknown) => error instanceof AppError && error.statusCode === 413,
    );
    const sharedPdf = Buffer.alloc(3.5 * 1024 * 1024);
    sharedPdf.write("%PDF-1.7\n");
    const sharedPayload = sharedPdf.toString("base64");
    const overTotal = sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Attachment",
        text: "Body",
        attachments: [1, 2, 3].map((index) => ({
            filename: `part-${index}.pdf`,
            contentType: "application/pdf",
            contentBase64: sharedPayload,
        })),
    });
    await assert.rejects(
        () => service.send(organizationId, mailboxId, overTotal),
        (error: unknown) => error instanceof AppError && error.statusCode === 413,
    );
    assert.equal(calls.messages.length, 0);

    const invalidBase64 = sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Attachment",
        text: "Body",
        attachments: [{
            filename: "invalid.pdf",
            contentType: "application/pdf",
            contentBase64: "%%%%",
        }],
    });
    await assert.rejects(
        () => service.send(organizationId, mailboxId, invalidBase64),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );

    assert.throws(() => sendEmailSchema.parse({
        to: ["valid@example.invalid\r\nBcc: attacker@example.invalid"],
        subject: "Invalid recipient",
        text: "Body",
    }));
    assert.throws(() => sendEmailSchema.parse({
        to: ["recipient@example.invalid"],
        subject: "Injected\r\nBcc: attacker@example.invalid",
        text: "Body",
    }));
});
