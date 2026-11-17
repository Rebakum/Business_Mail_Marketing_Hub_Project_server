import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createCampaignTestRateLimiter } from "../src/app/middleware/campaignTestRateLimiter";
import { createCampaignTestEmailService } from "../src/app/module/mailHub/campaignTestEmail";
import { campaignTestEmailSchema } from "../src/app/module/mailHub/mailMarketing.validation";

const organizationId = "00000000-0000-4000-8000-000000000001";
const campaignId = "00000000-0000-4000-8000-000000000002";
const mailboxId = "00000000-0000-4000-8000-000000000003";

function responseDouble() {
    const headers = new Map<string, string>();
    let statusCode = 200;
    let body: unknown;
    const response = {
        setHeader(name: string, value: string) {
            headers.set(name.toLowerCase(), value);
            return response;
        },
        status(code: number) {
            statusCode = code;
            return response;
        },
        json(value: unknown) {
            body = value;
            return response;
        },
    } as unknown as Response;
    return { response, headers, get statusCode() { return statusCode; }, get body() { return body; } };
}

test("campaign test email validates exactly one email address", () => {
    assert.equal(campaignTestEmailSchema.safeParse({ to: " ADMIN@example.invalid " }).data?.to, "admin@example.invalid");
    assert.equal(campaignTestEmailSchema.safeParse({ to: ["admin@example.invalid"] }).success, false);
    assert.equal(campaignTestEmailSchema.safeParse({ to: "not-an-email" }).success, false);
    assert.equal(campaignTestEmailSchema.safeParse({ to: "admin@example.invalid", cc: "other@example.invalid" }).success, false);
});

test("campaign test email is organization scoped and performs no campaign state writes", async () => {
    const lookups: Array<[string, string]> = [];
    let smtpVerifications = 0;
    const sent: Array<{ organizationId: string; mailboxId: string; input: {
        to: string[];
        subject: string;
        html: string;
        text: string;
        marketingUnsubscribeUrl: string;
    }; options: { saveToSent: false } }> = [];
    const service = createCampaignTestEmailService({
        requiresSmtpVerification: true,
        async findCampaign(orgId, id) {
            lookups.push([orgId, id]);
            return orgId === organizationId && id === campaignId
                ? {
                    id,
                    subjectLine: "Hello {{firstName}}",
                    mailboxId,
                    emailTemplate: {
                        subject: "Hello",
                        bodyHtml: "<p>Hi {{firstName}} at {{company}}</p>",
                        bodyText: null,
                    },
                }
                : null;
        },
        async findMailbox(orgId, id) {
            return orgId === organizationId && id === mailboxId
                ? { id: mailboxId }
                : null;
        },
        async verifySmtpConnection(orgId, id) {
            assert.deepEqual([orgId, id], [organizationId, mailboxId]);
            smtpVerifications += 1;
        },
        async send(orgId, id, input, options) {
            sent.push({ organizationId: orgId, mailboxId: id, input, options });
            return {
                messageId: "mock-test-id",
                acceptedCount: 1,
                rejectedCount: 0,
                acceptedRecipients: input.to,
                rejectedRecipients: [],
            };
        },
    });

    await assert.rejects(
        service("00000000-0000-4000-8000-000000000009", campaignId, "admin@example.invalid"),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    assert.equal(sent.length, 0);

    assert.deepEqual(await service(organizationId, campaignId, "admin@example.invalid"), { submitted: true });
    assert.deepEqual(lookups, [
        ["00000000-0000-4000-8000-000000000009", campaignId],
        [organizationId, campaignId],
    ]);
    assert.equal(smtpVerifications, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].organizationId, organizationId);
    assert.equal(sent[0].mailboxId, mailboxId);
    assert.deepEqual(sent[0].options, { saveToSent: false });
    assert.deepEqual(sent[0].input.to, ["admin@example.invalid"]);
    assert.equal(sent[0].input.subject, "[Test] Hello Test Recipient");
    assert.match(sent[0].input.html, /Test unsubscribe link \(inactive\)/);
    assert.match(sent[0].input.text, /unsubscribe link is inactive/);
    assert.match(sent[0].input.marketingUnsubscribeUrl, /^https:\/\/example\.invalid\/test-unsubscribe\?test=true$/);
});

test("campaign test email rejects missing mailbox or body", async () => {
    type TestCampaign = {
        id: string;
        subjectLine: string | null;
        mailboxId: string | null;
        emailTemplate: { subject: string; bodyHtml: string; bodyText: string | null } | null;
    };
    const baseCampaign = {
        id: campaignId,
        subjectLine: "Test",
        mailboxId,
        emailTemplate: { subject: "Test", bodyHtml: "<p>Content</p>", bodyText: null },
    };
    const createService = (
        campaign: TestCampaign | null,
        mailbox: { id: string } | null,
    ) => createCampaignTestEmailService({
        requiresSmtpVerification: true,
        async findCampaign() { return campaign; },
        async findMailbox() { return mailbox; },
        async verifySmtpConnection() {},
        async send(_organizationId, _mailboxId, input) {
            return {
                messageId: "mock-test-id",
                acceptedCount: 1,
                rejectedCount: 0,
                acceptedRecipients: input.to,
                rejectedRecipients: [],
            };
        },
    });

    await assert.rejects(
        createService({ ...baseCampaign, mailboxId: null }, { id: mailboxId })(
            organizationId, campaignId, "admin@example.invalid",
        ),
        /CAMPAIGN_TEST_MAILBOX_REQUIRED/,
    );
    await assert.rejects(
        createService({ ...baseCampaign, emailTemplate: { ...baseCampaign.emailTemplate, bodyHtml: "<script>alert(1)</script>" } }, {
            id: mailboxId,
        })(organizationId, campaignId, "admin@example.invalid"),
        /CAMPAIGN_TEST_BODY_REQUIRED/,
    );
});

test("campaign test email requires a fresh SMTP verification before SMTP submission", async () => {
    let sendCount = 0;
    const service = createCampaignTestEmailService({
        requiresSmtpVerification: true,
        async findCampaign() {
            return {
                id: campaignId,
                subjectLine: "Test",
                mailboxId,
                emailTemplate: { subject: "Test", bodyHtml: "<p>Body</p>", bodyText: null },
            };
        },
        async findMailbox() { return { id: mailboxId }; },
        async verifySmtpConnection() { throw new Error("SMTP is unavailable"); },
        async send() {
            sendCount += 1;
            return {
                messageId: "mock-test-id",
                acceptedCount: 1,
                rejectedCount: 0,
                acceptedRecipients: ["admin@example.invalid"],
                rejectedRecipients: [],
            };
        },
    });

    await assert.rejects(
        service(organizationId, campaignId, "admin@example.invalid"),
        /CAMPAIGN_TEST_MAILBOX_UNVERIFIED/,
    );
    assert.equal(sendCount, 0);
});

test("campaign test email reports simulated provider rejection as failure", async () => {
    let smtpVerifications = 0;
    const service = createCampaignTestEmailService({
        requiresSmtpVerification: false,
        async findCampaign() {
            return {
                id: campaignId,
                subjectLine: "Test",
                mailboxId,
                emailTemplate: { subject: "Test", bodyHtml: "<p>Body</p>", bodyText: null },
            };
        },
        async findMailbox() { return { id: mailboxId }; },
        async verifySmtpConnection() { smtpVerifications += 1; },
        async send() {
            return {
                messageId: null,
                acceptedCount: 0,
                rejectedCount: 1,
                acceptedRecipients: [],
                rejectedRecipients: ["reject@mock-fail.invalid"],
            };
        },
    });

    await assert.rejects(
        service(organizationId, campaignId, "reject@mock-fail.invalid"),
        (error: unknown) =>
            error instanceof AppError &&
            error.statusCode === 502 &&
            error.message === "CAMPAIGN_TEST_SUBMISSION_FAILED",
    );
    assert.equal(smtpVerifications, 0);
});

test("campaign test SMTP failures are reduced to a safe error", async () => {
    const service = createCampaignTestEmailService({
        requiresSmtpVerification: true,
        async findCampaign() {
            return {
                id: campaignId,
                subjectLine: "Test",
                mailboxId,
                emailTemplate: { subject: "Test", bodyHtml: "<p>Body</p>", bodyText: null },
            };
        },
        async findMailbox() { return { id: mailboxId }; },
        async verifySmtpConnection() {},
        async send() {
            throw new Error("SMTP secret host=mail.private.invalid password=hunter2");
        },
    });
    await assert.rejects(
        service(organizationId, campaignId, "admin@example.invalid"),
        (error: unknown) => {
            assert.ok(error instanceof AppError);
            assert.equal(error.statusCode, 502);
            assert.equal(error.message, "CAMPAIGN_TEST_SUBMISSION_FAILED");
            assert.doesNotMatch(error.message, /mail\.private|hunter2|SMTP secret/);
            return true;
        },
    );
});

test("campaign test rate limit allows five requests per admin and isolates administrators", () => {
    let currentTime = 1_000;
    const limiter = createCampaignTestRateLimiter({ max: 5, windowMs: 600_000, now: () => currentTime });
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = responseDouble();
        let nextCalled = false;
        limiter({ user: { userId: "admin-one" } } as Request, response.response, () => { nextCalled = true; });
        assert.equal(nextCalled, true);
    }

    const rejected = responseDouble();
    let rejectedNext = false;
    limiter({ user: { userId: "admin-one" } } as Request, rejected.response, () => { rejectedNext = true; });
    assert.equal(rejectedNext, false);
    assert.equal(rejected.statusCode, 429);
    assert.equal((rejected.body as { error: { code: string } }).error.code, "RATE_LIMITED");

    const otherAdmin = responseDouble();
    let otherAdminNext = false;
    limiter({ user: { userId: "admin-two" } } as Request, otherAdmin.response, () => { otherAdminNext = true; });
    assert.equal(otherAdminNext, true);

    currentTime += 600_001;
    const afterWindow = responseDouble();
    let afterWindowNext = false;
    limiter({ user: { userId: "admin-one" } } as Request, afterWindow.response, () => { afterWindowNext = true; });
    assert.equal(afterWindowNext, true);
});
