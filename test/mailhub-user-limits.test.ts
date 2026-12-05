import assert from "node:assert/strict";
import { test } from "node:test";
import {
    resolveCampaignSendLimits,
    usesCustomerMailHubLimits,
} from "../src/app/module/mailHub/mailHubSendLimits";
import {
    assertDirectSendQuotaAvailable,
    utcDayBounds,
} from "../src/app/module/mailHub/mailHubUsage.service";
import { AppError } from "../src/app/errorHelpers/AppError";

test("customer campaign limits are capped by configured defaults", () => {
    const defaults = {
        customerDailySendLimit: 100,
        customerRatePerMinute: 5,
        staffRatePerMinute: 60,
    };

    assert.deepEqual(resolveCampaignSendLimits(null, true, defaults), {
        dailySendLimit: 100,
        ratePerMinute: 5,
    });
    assert.deepEqual(resolveCampaignSendLimits({
        dailySendLimit: 500,
        ratePerMinute: 60,
    }, true, defaults), {
        dailySendLimit: 100,
        ratePerMinute: 5,
    });
    assert.deepEqual(resolveCampaignSendLimits({
        dailySendLimit: 30,
        ratePerMinute: 2,
    }, true, defaults), {
        dailySendLimit: 30,
        ratePerMinute: 2,
    });
    assert.deepEqual(resolveCampaignSendLimits({
        dailySendLimit: 200,
        ratePerMinute: 20,
    }, true, defaults), {
        dailySendLimit: 100,
        ratePerMinute: 5,
    });
});

test("other staff campaign limits preserve the nullable daily cap and rate fallback", () => {
    assert.deepEqual(resolveCampaignSendLimits(null, false, {
        customerDailySendLimit: 100,
        customerRatePerMinute: 5,
        staffRatePerMinute: 60,
    }), {
        dailySendLimit: null,
        ratePerMinute: 60,
    });
});

test("Super Admin personal workspaces use the same campaign limits as customer workspaces", () => {
    const defaults = {
        customerDailySendLimit: 100,
        customerRatePerMinute: 5,
        staffRatePerMinute: 60,
    };
    const superAdmin = { accountType: "STAFF", platformRole: "SUPER_ADMIN" };
    assert.equal(usesCustomerMailHubLimits(superAdmin), true);
    assert.equal(usesCustomerMailHubLimits({ accountType: "STAFF", platformRole: "EMPLOYEE" }), false);
    assert.deepEqual(resolveCampaignSendLimits(null, usesCustomerMailHubLimits(superAdmin), defaults), {
        dailySendLimit: 100,
        ratePerMinute: 5,
    });
});

test("daily send windows reset at UTC midnight and direct-send cap rejects at the limit", () => {
    const bounds = utcDayBounds(new Date("2026-11-14T23:59:30.000Z"));
    assert.equal(bounds.start.toISOString(), "2026-11-14T00:00:00.000Z");
    assert.equal(bounds.end.toISOString(), "2026-11-15T00:00:00.000Z");
    assert.doesNotThrow(() => assertDirectSendQuotaAvailable(24, 25, bounds.end));
    assert.throws(
        () => assertDirectSendQuotaAvailable(25, 25, bounds.end),
        (error: unknown) =>
            error instanceof AppError &&
            error.statusCode === 429 &&
            error.message.includes("2026-11-15T00:00:00.000Z"),
    );
});
