import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/app/errorHelpers/AppError";
import {
    createUnsubscribeToken,
    decryptUnsubscribeToken,
} from "../src/app/module/mailHub/mailMarketing.service";
import { startCampaignWorker } from "../src/app/module/mailHub/mailMarketing.queue";
import {
    campaignInputSchema,
    contactInputSchema,
    publicUnsubscribeSchema,
} from "../src/app/module/mailHub/mailMarketing.validation";
import { sendEmailSchema } from "../src/app/module/mailHub/mailbox.validation";

const context = {
    organizationId: "00000000-0000-4000-8000-000000000001",
    contactId: "00000000-0000-4000-8000-000000000002",
    campaignRecipientId: "00000000-0000-4000-8000-000000000003",
};

test("marketing contacts require a recorded consent source when consent is enabled", () => {
    assert.equal(contactInputSchema.safeParse({
        email: "person@example.invalid",
        marketingConsent: true,
    }).success, false);

    const parsed = contactInputSchema.parse({
        email: "  PERSON@example.invalid ",
        marketingConsent: true,
        consentSource: "signup form",
    });
    assert.equal(parsed.email, "person@example.invalid");
});

test("campaign lists must contain unique organization resource references", () => {
    const repeatedId = "00000000-0000-4000-8000-000000000004";
    assert.equal(campaignInputSchema.safeParse({
        name: "Launch",
        subjectLine: "Update",
        templateId: repeatedId,
        mailboxId: "00000000-0000-4000-8000-000000000005",
        listIds: [repeatedId, repeatedId],
    }).success, false);
});

test("public unsubscribe accepts only opaque URL-safe tokens", () => {
    assert.equal(publicUnsubscribeSchema.safeParse({ token: "A".repeat(43) }).success, true);
    assert.equal(publicUnsubscribeSchema.safeParse({ token: "invalid token" }).success, false);
    assert.equal(publicUnsubscribeSchema.safeParse({ token: "A".repeat(20) }).success, false);
});

test("marketing unsubscribe headers require an HTTPS URL without injection characters", () => {
    const baseRequest = {
        to: ["person@example.invalid"],
        subject: "News",
        text: "Update",
    };
    assert.equal(sendEmailSchema.safeParse({
        ...baseRequest,
        marketingUnsubscribeUrl: "https://mail.example.invalid/api/v1/mail-hub/unsubscribe?token=abc",
    }).success, true);
    assert.equal(sendEmailSchema.safeParse({
        ...baseRequest,
        marketingUnsubscribeUrl: "http://mail.example.invalid/unsubscribe",
    }).success, false);
    assert.equal(sendEmailSchema.safeParse({
        ...baseRequest,
        marketingUnsubscribeUrl: "https://mail.example.invalid/\r\nBcc:attacker@example.invalid",
    }).success, false);
});

test("unsubscribe tokens are encrypted and bound to organization, contact, and recipient", () => {
    const previousKey = process.env.MAILHUB_UNSUBSCRIBE_TOKEN_KEY;
    process.env.MAILHUB_UNSUBSCRIBE_TOKEN_KEY = "11".repeat(32);
    try {
        const envelope = createUnsubscribeToken(context);
        assert.equal(decryptUnsubscribeToken(envelope, context), envelope.token);
        assert.notEqual(envelope.tokenHash, envelope.token);
        assert.throws(
            () => decryptUnsubscribeToken(envelope, { ...context, organizationId: "00000000-0000-4000-8000-000000000006" }),
            (error: unknown) => error instanceof AppError && error.statusCode === 503,
        );
    } finally {
        if (previousKey === undefined) delete process.env.MAILHUB_UNSUBSCRIBE_TOKEN_KEY;
        else process.env.MAILHUB_UNSUBSCRIBE_TOKEN_KEY = previousKey;
    }
});

test("campaign worker remains disabled outside explicitly enabled production", async () => {
    const previousNodeEnvironment = process.env.NODE_ENV;
    const previousWorkerFlag = process.env.MAILHUB_CAMPAIGN_WORKER_ENABLED;
    process.env.NODE_ENV = "test";
    process.env.MAILHUB_CAMPAIGN_WORKER_ENABLED = "true";
    try {
        await assert.rejects(
            () => startCampaignWorker(),
            (error: unknown) => error instanceof AppError && error.statusCode === 503,
        );
    } finally {
        if (previousNodeEnvironment === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previousNodeEnvironment;
        if (previousWorkerFlag === undefined) delete process.env.MAILHUB_CAMPAIGN_WORKER_ENABLED;
        else process.env.MAILHUB_CAMPAIGN_WORKER_ENABLED = previousWorkerFlag;
    }
});
