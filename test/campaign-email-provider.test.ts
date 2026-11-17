import assert from "node:assert/strict";
import { test } from "node:test";
import { sendEmailSchema } from "../src/app/module/mailHub/mailbox.validation";
import {
    assertCampaignEmailProviderAllowed,
    createCampaignEmailProvider,
    createMockCampaignEmailProvider,
    type CampaignEmailProvider,
} from "../src/app/module/mailHub/campaignEmailProvider";

test("mock provider returns synthetic accepted and rejected responses without real delivery", async () => {
    const provider = createMockCampaignEmailProvider();
    const result = await provider.send("org-1", "mailbox-1", sendEmailSchema.parse({
        to: ["accepted@example.invalid", "reject@mock-fail.invalid"],
        subject: "synthetic test",
        text: "not delivered",
    }));

    assert.equal(result.acceptedCount, 1);
    assert.equal(result.rejectedCount, 1);
    assert.deepEqual(result.acceptedRecipients, ["accepted@example.invalid"]);
    assert.deepEqual(result.rejectedRecipients, ["reject@mock-fail.invalid"]);
    assert.match(result.messageId ?? "", /^mock-[0-9a-f-]+@mailhub\.invalid$/i);
});

test("mock provider fails closed for non-synthetic recipient domains", async () => {
    const provider = createMockCampaignEmailProvider();
    await assert.rejects(
        () => provider.send("org-1", "mailbox-1", sendEmailSchema.parse({
            to: ["person@example.com"],
            subject: "must not send",
            text: "not delivered",
        })),
        /accepts only synthetic \.invalid recipients/,
    );
});

test("mock provider selection requires explicit staging-only enablement", () => {
    assert.doesNotThrow(() => assertCampaignEmailProviderAllowed({
        NODE_ENV: "test",
        MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "smtp",
    }));
    assert.doesNotThrow(() => assertCampaignEmailProviderAllowed({
        NODE_ENV: "development",
        MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "mock",
        MAILHUB_DEPLOYMENT_ENV: "staging",
        MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED: true,
    }));
    for (const config of [
        { NODE_ENV: "test" as const, MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "mock" as const },
        {
            NODE_ENV: "production" as const,
            MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "mock" as const,
            MAILHUB_DEPLOYMENT_ENV: "staging" as const,
            MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED: true,
        },
        {
            NODE_ENV: "production" as const,
            MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "mock" as const,
            MAILHUB_DEPLOYMENT_ENV: "production" as const,
            MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED: true,
        },
        {
            NODE_ENV: "development" as const,
            MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "mock" as const,
            MAILHUB_DEPLOYMENT_ENV: "staging" as const,
            MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED: false,
        },
    ]) {
        assert.throws(
            () => assertCampaignEmailProviderAllowed(config),
            /explicit staging-only enablement/,
        );
    }
});

test("SMTP remains the default provider and mock selection does not call it", async () => {
    let smtpCalls = 0;
    const smtpProvider: CampaignEmailProvider = {
        async send() {
            smtpCalls += 1;
            return {
                messageId: "smtp-test",
                acceptedCount: 1,
                rejectedCount: 0,
                acceptedRecipients: ["accepted@example.invalid"],
                rejectedRecipients: [],
            };
        },
    };
    const defaultProvider = createCampaignEmailProvider({ NODE_ENV: "test" }, smtpProvider);
    assert.equal(defaultProvider, smtpProvider);

    const mockProvider = createCampaignEmailProvider({
        NODE_ENV: "development",
        MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "mock",
        MAILHUB_DEPLOYMENT_ENV: "staging",
        MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED: true,
    }, smtpProvider);
    const result = await mockProvider.send("org-1", "mailbox-1", sendEmailSchema.parse({
        to: ["accepted@example.invalid"],
        subject: "synthetic test",
        text: "not delivered",
    }));
    assert.equal(result.acceptedCount, 1);
    assert.equal(smtpCalls, 0);
});
