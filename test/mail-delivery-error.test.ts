import assert from "node:assert/strict";
import { test } from "node:test";
import {
    campaignRetryDelayMs,
    classifyMailDeliveryError,
} from "../src/app/module/mailHub/mailDeliveryError";
import {
    CAMPAIGN_RETRY_DELAYS_MS,
    CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS,
    MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
} from "../src/app/module/mailHub/mailMarketing.limits";

test("SMTP and nodemailer errors are classified into safe delivery categories", () => {
    const cases: Array<[unknown, string]> = [
        [Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), "TRANSIENT"],
        [Object.assign(new Error("reset"), { code: "ECONNRESET" }), "TRANSIENT"],
        [Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), "TRANSIENT"],
        [Object.assign(new Error("dns"), { code: "EAI_AGAIN" }), "TRANSIENT"],
        [Object.assign(new Error("quota"), { responseCode: 452, response: "452 quota exceeded" }), "RATE_LIMIT"],
        [Object.assign(new Error("throttled"), { responseCode: 450, response: "450 too many messages" }), "RATE_LIMIT"],
        [Object.assign(new Error("recipient"), { responseCode: 550, response: "550 rejected" }), "PERMANENT_RECIPIENT"],
        [Object.assign(new Error("auth"), { code: "EAUTH", responseCode: 535 }), "MAILBOX_AUTH"],
        [Object.assign(new Error("config"), { code: "CONFIG" }), "CONFIG"],
    ];
    for (const [error, expected] of cases) {
        assert.equal(classifyMailDeliveryError(error).errorCode, expected);
    }
});

test("retry policy has one initial attempt plus three delayed retries", () => {
    assert.equal(MAX_CAMPAIGN_RECIPIENT_ATTEMPTS, 4);
    assert.deepEqual([...CAMPAIGN_RETRY_DELAYS_MS], [60_000, 300_000, 1_800_000]);
    assert.equal(CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS, 1_800_000);
});

test("only temporary and rate-limit errors retry within the configured maximum", () => {
    const delay = (errorCode: Parameters<typeof campaignRetryDelayMs>[0], attempt: number) =>
        campaignRetryDelayMs(
            errorCode,
            attempt,
            MAX_CAMPAIGN_RECIPIENT_ATTEMPTS,
            CAMPAIGN_RETRY_DELAYS_MS,
            CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS,
        );

    assert.equal(delay("TRANSIENT", 1), 60_000);
    assert.equal(delay("TRANSIENT", 2), 300_000);
    assert.equal(delay("RATE_LIMIT", 1), 1_800_000);
    assert.equal(delay("PERMANENT_RECIPIENT", 1), null);
    assert.equal(delay("MAILBOX_AUTH", 1), null);
    assert.equal(delay("CONFIG", 1), null);
    assert.equal(delay("TRANSIENT", MAX_CAMPAIGN_RECIPIENT_ATTEMPTS), null);
    assert.equal(delay("RATE_LIMIT", MAX_CAMPAIGN_RECIPIENT_ATTEMPTS), null);
});
