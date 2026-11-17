import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/app/errorHelpers/AppError";
import {
    createCampaignSnapshot,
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
            status: "ACTIVE",
            marketingConsentAt: null,
            suppressed: false,
        },
        {
            id: "bad-address",
            email: "invalid-address",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            suppressed: false,
        },
    ]);

    await assert.rejects(
        createCampaignSnapshot(state.transaction),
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
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            suppressed: false,
        },
        {
            id: "no-consent",
            email: "no-consent@example.invalid",
            status: "ACTIVE",
            marketingConsentAt: null,
            suppressed: false,
        },
        {
            id: "suppressed",
            email: "suppressed@example.invalid",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            suppressed: true,
        },
        {
            id: "invalid",
            email: "not-an-email",
            status: "ACTIVE",
            marketingConsentAt: new Date(),
            suppressed: false,
        },
        {
            id: "archived",
            email: "archived@example.invalid",
            status: "ARCHIVED",
            marketingConsentAt: new Date(),
            suppressed: false,
        },
    ]);

    const snapshot = await createCampaignSnapshot(state.transaction);
    assert.deepEqual(snapshot, { eligibleRecipients: 1, skippedRecipients: 4 });
    assert.deepEqual(state.recipients, ["valid"]);
    assert.deepEqual(state.enqueued, ["recipient-valid"]);
    assert.equal(state.getSkippedCount(), 4);
});
