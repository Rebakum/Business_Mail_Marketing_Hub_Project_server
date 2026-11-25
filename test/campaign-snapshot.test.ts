import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/app/errorHelpers/AppError";
import {
    createCampaignSnapshot,
    evaluateRecipientEligibility,
    type CampaignSnapshotContact,
    type CampaignSnapshotTransaction,
} from "../src/app/module/mailHub/campaignSnapshot";

function fakeSnapshotTransaction(contacts: CampaignSnapshotContact[]) {
    const recipients: string[] = [];
    const enqueued: string[] = [];
    let skippedCount: number | null = null;
    const transaction: CampaignSnapshotTransaction = {
        async countTargetContacts() {
            return contacts.length;
        },
        async findTargetContacts(cursor, limit) {
            const start = cursor ? contacts.findIndex(({ id }) => id === cursor) + 1 : 0;
            return contacts.slice(start, start + limit);
        },
        async createRecipients(batch) {
            const created = batch.map(({ id }) => {
                recipients.push(id);
                return { id: `recipient-${id}` };
            });
            return created;
        },
        async enqueueRecipients(recipientIds) {
            enqueued.push(...recipientIds);
        },
        async setSkippedCount(count) {
            skippedCount = count;
        },
    };
    return { transaction, recipients, enqueued, getSkippedCount: () => skippedCount };
}

test("campaign snapshot rejects zero valid recipients without queue writes", async () => {
    const state = fakeSnapshotTransaction([
        {
            id: "no-consent",
            email: "person@example.invalid",
            source: "manual",
            status: "ACTIVE",
            marketingConsentAt: null,
            emailVerifiedAt: null,
            suppressed: false,
        },
        {
            id: "bad-address",
            email: "invalid-address",
            source: "manual",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            emailVerifiedAt: null,
            suppressed: false,
        },
    ]);

    await assert.rejects(
        createCampaignSnapshot(state.transaction, "WARN"),
        (error: unknown) =>
            error instanceof AppError &&
            error.statusCode === 409 &&
            /no eligible recipients/i.test(error.message),
    );
    assert.deepEqual(state.recipients, []);
    assert.deepEqual(state.enqueued, []);
    assert.equal(state.getSkippedCount(), null);
});

test("campaign snapshot enqueues only valid, consented, unsuppressed contacts", async () => {
    const state = fakeSnapshotTransaction([
        {
            id: "valid",
            email: "PERSON@example.invalid",
            source: "manual",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            emailVerifiedAt: null,
            suppressed: false,
        },
        {
            id: "no-consent",
            email: "no-consent@example.invalid",
            source: "manual",
            status: "ACTIVE",
            marketingConsentAt: null,
            emailVerifiedAt: null,
            suppressed: false,
        },
        {
            id: "suppressed",
            email: "suppressed@example.invalid",
            source: "manual",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            emailVerifiedAt: null,
            suppressed: true,
        },
        {
            id: "invalid",
            email: "not-an-email",
            source: "manual",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            emailVerifiedAt: null,
            suppressed: false,
        },
        {
            id: "archived",
            email: "archived@example.invalid",
            source: "manual",
            status: "ARCHIVED",
            marketingConsentAt: new Date(),
            emailVerifiedAt: null,
            suppressed: false,
        },
    ]);

    const snapshot = await createCampaignSnapshot(state.transaction, "WARN");
    assert.deepEqual(snapshot, { eligibleRecipients: 1, skippedRecipients: 4 });
    assert.deepEqual(state.recipients, ["valid"]);
    assert.deepEqual(state.enqueued, ["recipient-valid"]);
    assert.equal(state.getSkippedCount(), 4);
});

test("verification eligibility follows every mode and contact source", () => {
    const modes = ["OFF", "WARN", "ENFORCE"] as const;
    const sources = ["manual", "csv-import", "website-signup", null, "legacy-source"] as const;

    for (const verificationMode of modes) {
        for (const source of sources) {
            for (const emailVerifiedAt of [null, new Date()] as const) {
                const result = evaluateRecipientEligibility({
                    id: `${source}-${verificationMode}`,
                    email: "person@example.invalid",
                    source,
                    status: "ACTIVE",
                    marketingConsentAt: new Date(),
                    emailVerifiedAt,
                    suppressed: false,
                }, verificationMode);
                const shouldRequireVerification = source === "website-signup" || verificationMode === "ENFORCE";
                const expectedEligible = Boolean(emailVerifiedAt) || !shouldRequireVerification;
                assert.equal(result.eligible, expectedEligible, `${source} / ${verificationMode} / ${emailVerifiedAt ? "verified" : "unverified"}`);
                if (!expectedEligible) {
                    assert.deepEqual(result, { eligible: false, reason: "EMAIL_NOT_VERIFIED" });
                }
            }
        }
    }
});

test("consent, suppression, status, and email checks block every verification mode", () => {
    const ineligibleContacts: Array<{
        contact: CampaignSnapshotContact;
        reason: string;
    }> = [
        {
            contact: {
                id: "no-consent",
                email: "person@example.invalid",
                source: "manual",
                status: "ACTIVE",
                marketingConsentAt: null,
                emailVerifiedAt: new Date(),
                suppressed: false,
            },
            reason: "NO_MARKETING_CONSENT",
        },
        {
            contact: {
                id: "suppressed",
                email: "person@example.invalid",
                source: "manual",
                status: "ACTIVE",
                marketingConsentAt: new Date(),
                emailVerifiedAt: new Date(),
                suppressed: true,
            },
            reason: "SUPPRESSED",
        },
        {
            contact: {
                id: "unsubscribed",
                email: "person@example.invalid",
                source: "manual",
                status: "UNSUBSCRIBED",
                marketingConsentAt: new Date(),
                emailVerifiedAt: new Date(),
                suppressed: false,
            },
            reason: "SUPPRESSED",
        },
        {
            contact: {
                id: "inactive",
                email: "person@example.invalid",
                source: "manual",
                status: "ARCHIVED",
                marketingConsentAt: new Date(),
                emailVerifiedAt: new Date(),
                suppressed: false,
            },
            reason: "CONTACT_INACTIVE",
        },
        {
            contact: {
                id: "invalid-email",
                email: "not-an-email",
                source: "manual",
                status: "ACTIVE",
                marketingConsentAt: new Date(),
                emailVerifiedAt: new Date(),
                suppressed: false,
            },
            reason: "INVALID_EMAIL_FORMAT",
        },
    ];

    for (const verificationMode of ["OFF", "WARN", "ENFORCE"] as const) {
        for (const { contact, reason } of ineligibleContacts) {
            assert.deepEqual(
                evaluateRecipientEligibility(contact, verificationMode),
                { eligible: false, reason },
            );
        }
    }
});

test("campaign snapshot uses the source-based verification policy", async () => {
    const state = fakeSnapshotTransaction([
        {
            id: "manual-unverified",
            email: "manual@example.invalid",
            source: "manual",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            emailVerifiedAt: null,
            suppressed: false,
        },
        {
            id: "website-unverified",
            email: "website@example.invalid",
            source: "website-signup",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            emailVerifiedAt: null,
            suppressed: false,
        },
    ]);

    const snapshot = await createCampaignSnapshot(state.transaction, "WARN");

    assert.deepEqual(snapshot, { eligibleRecipients: 1, skippedRecipients: 1 });
    assert.deepEqual(state.recipients, ["manual-unverified"]);
    assert.deepEqual(state.enqueued, ["recipient-manual-unverified"]);
});
