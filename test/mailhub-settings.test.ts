import assert from "node:assert/strict";
import { test } from "node:test";
import { DelayedError } from "bullmq";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createMailHubSettingsService } from "../src/app/module/mailHub/mailHubSettings.service";
import {
    delayCampaignJobUntil,
    getCampaignThrottleUntil,
} from "../src/app/module/mailHub/mailMarketing.limits";
import {
    isCustomerMailHubLimitInputAllowed,
    mailHubSettingsInputSchema,
} from "../src/app/module/mailHub/mailHubSettings.validation";

const organizationId = "00000000-0000-4000-8000-000000000001";
const otherOrganizationId = "00000000-0000-4000-8000-000000000002";
const mailboxId = "00000000-0000-4000-8000-000000000003";
const otherMailboxId = "00000000-0000-4000-8000-000000000004";

const validInput = {
    dailySendLimit: 500,
    ratePerMinute: 60,
    defaultMailboxId: mailboxId,
    verificationMode: "WARN" as const,
};

function createSettingsFixture() {
    const organizations = new Set([organizationId, otherOrganizationId]);
    const mailboxes = new Map([
        [mailboxId, organizationId],
        [otherMailboxId, otherOrganizationId],
    ]);
    const records = new Map<string, {
        organizationId: string;
        dailySendLimit: number | null;
        ratePerMinute: number | null;
        defaultMailboxId: string | null;
        verificationMode: "OFF" | "WARN" | "ENFORCE";
        createdAt: Date;
        updatedAt: Date;
    }>();
    const service = createMailHubSettingsService({
        async organizationExists(id) {
            return organizations.has(id);
        },
        async mailboxBelongsToOrganization(id, mailbox) {
            return mailboxes.get(mailbox) === id;
        },
        async find(id) {
            return records.get(id) ?? null;
        },
        async save(id, input) {
            const existing = records.get(id);
            const now = new Date();
            const record = {
                organizationId: id,
                ...input,
                verificationMode: input.verificationMode ?? existing?.verificationMode ?? "WARN",
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
            };
            records.set(id, record);
            return record;
        },
    });
    return { service, records };
}

test("Mail Hub settings validate nullable limits and supported bounds", () => {
    assert.equal(mailHubSettingsInputSchema.safeParse(validInput).success, true);
    assert.equal(mailHubSettingsInputSchema.safeParse({
        dailySendLimit: null,
        ratePerMinute: null,
        defaultMailboxId: null,
    }).success, true);
    for (const dailySendLimit of [0, 1_000_001, 1.5]) {
        assert.equal(mailHubSettingsInputSchema.safeParse({ ...validInput, dailySendLimit }).success, false);
    }
    for (const ratePerMinute of [0, 601, 1.5]) {
        assert.equal(mailHubSettingsInputSchema.safeParse({ ...validInput, ratePerMinute }).success, false);
    }
    assert.equal(mailHubSettingsInputSchema.safeParse({ ...validInput, extra: true }).success, false);
    assert.equal(mailHubSettingsInputSchema.safeParse({ ...validInput, verificationMode: "INVALID" }).success, false);
});

test("customers cannot set sending limits above configured defaults", () => {
    const attemptedCustomerIncrease = mailHubSettingsInputSchema.parse({
        ...validInput,
        dailySendLimit: 200,
        ratePerMinute: 5,
    });
    assert.equal(isCustomerMailHubLimitInputAllowed(attemptedCustomerIncrease, {
        dailySendLimit: 100,
        ratePerMinute: 5,
    }), false);
});

test("Mail Hub settings are organization-scoped and reject another organization's mailbox", async () => {
    const { service, records } = createSettingsFixture();
    const absentSettings = await service.get(organizationId);
    assert.deepEqual(
        [absentSettings.dailySendLimit, absentSettings.ratePerMinute, absentSettings.defaultMailboxId, absentSettings.verificationMode],
        [null, null, null, "WARN"],
    );

    const saved = await service.put(organizationId, mailHubSettingsInputSchema.parse(validInput));
    assert.equal(saved.organizationId, organizationId);
    assert.equal(saved.verificationMode, "WARN");
    const enforced = await service.put(organizationId, {
        ...validInput,
        verificationMode: "ENFORCE",
    });
    assert.equal(enforced.verificationMode, "ENFORCE");
    assert.equal((await service.get(otherOrganizationId)).dailySendLimit, null);
    await assert.rejects(
        () => service.put(otherOrganizationId, mailHubSettingsInputSchema.parse({
            ...validInput,
            defaultMailboxId: mailboxId,
        })),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );
    assert.equal(records.has(otherOrganizationId), false);
    await assert.rejects(
        () => service.get("00000000-0000-4000-8000-000000000099"),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
});

test("daily send limits defer jobs until the next UTC day without treating them as failures", async (t) => {
    const now = new Date("2026-11-14T18:08:00.000Z");
    t.mock.method(Date, "now", () => now.getTime());
    const until = getCampaignThrottleUntil(now, {
        dailySendLimit: 2,
        submittedToday: 2,
        ratePerMinute: 60,
        submittedInLastMinute: 0,
        oldestRecentSubmission: null,
    });
    assert.equal(until?.toISOString(), "2026-11-15T00:00:00.000Z");
    assert.equal(getCampaignThrottleUntil(now, {
        dailySendLimit: null,
        submittedToday: 50,
        ratePerMinute: 60,
        submittedInLastMinute: 0,
        oldestRecentSubmission: null,
    }), null);

    const scheduled: Array<{ timestamp: number; token?: string }> = [];
    await assert.rejects(
        () => delayCampaignJobUntil({
            token: "job-lock",
            async moveToDelayed(timestamp, token) {
                scheduled.push({ timestamp, token });
            },
        }, until!),
        DelayedError,
    );
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].timestamp, until.getTime());
    assert.equal(scheduled[0].token, "job-lock");
});

test("per-organization rate limits defer until a recent submission leaves the minute window", () => {
    const now = new Date("2026-11-14T18:08:00.000Z");
    const oldestRecentSubmission = new Date("2026-11-14T18:07:30.000Z");
    assert.equal(getCampaignThrottleUntil(now, {
        dailySendLimit: null,
        submittedToday: 0,
        ratePerMinute: 1,
        submittedInLastMinute: 1,
        oldestRecentSubmission,
    })?.toISOString(), "2026-11-14T18:08:30.000Z");
});
