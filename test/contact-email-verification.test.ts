import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
    createContactEmailVerificationToken,
    isContactEmailVerificationChallengeActive,
} from "../src/app/module/mailHub/mailMarketing.service";
import { isCampaignRecipientSubjectToEmailVerification } from "../src/app/module/mailHub/campaignSnapshot";

test("contact verification tokens are 256-bit base64url values stored as SHA-256 hashes", () => {
    const { token, tokenHash } = createContactEmailVerificationToken();

    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.match(tokenHash, /^[a-f0-9]{64}$/);
    assert.notEqual(tokenHash, token);
    assert.equal(tokenHash, createHash("sha256").update(token, "utf8").digest("hex"));
});

test("campaign recipients are grandfathered unless queued at or after the verification cutoff", () => {
    const cutoff = new Date("2026-11-25T12:00:00.000Z");

    assert.equal(isCampaignRecipientSubjectToEmailVerification(null, cutoff), false);
    assert.equal(isCampaignRecipientSubjectToEmailVerification(new Date(cutoff.getTime() - 1), cutoff), false);
    assert.equal(isCampaignRecipientSubjectToEmailVerification(cutoff, cutoff), true);
    assert.equal(isCampaignRecipientSubjectToEmailVerification(new Date(cutoff.getTime() + 1), cutoff), true);
    assert.equal(isCampaignRecipientSubjectToEmailVerification(cutoff, null), false);
});

test("contact verification challenges require an unused, unrevoked, unexpired token", () => {
    const now = new Date("2026-11-25T12:00:00.000Z");

    assert.equal(isContactEmailVerificationChallengeActive({
        expiresAt: new Date(now.getTime() + 1),
        usedAt: null,
        revokedAt: null,
    }, now.getTime()), true);
    assert.equal(isContactEmailVerificationChallengeActive({
        expiresAt: now,
        usedAt: null,
        revokedAt: null,
    }, now.getTime()), false);
    assert.equal(isContactEmailVerificationChallengeActive({
        expiresAt: new Date(now.getTime() + 1),
        usedAt: now,
        revokedAt: null,
    }, now.getTime()), false);
    assert.equal(isContactEmailVerificationChallengeActive({
        expiresAt: new Date(now.getTime() + 1),
        usedAt: null,
        revokedAt: now,
    }, now.getTime()), false);
});
