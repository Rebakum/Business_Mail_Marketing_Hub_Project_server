import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
    assertContactEmailVerificationResendAllowed,
    contactEmailVerificationUpdateData,
    createContactEmailVerificationToken,
    isContactEmailVerificationChallengeActive,
    revokeActiveContactEmailVerificationChallenges,
} from "../src/app/module/mailHub/mailMarketing.service";
import {
    evaluateRecipientEligibility,
    isCampaignRecipientSubjectToEmailVerification,
} from "../src/app/module/mailHub/campaignSnapshot";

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

test("successful verification updates only the verification timestamp, preserving consent fields", () => {
    const verifiedAt = new Date("2026-11-25T12:00:00.000Z");
    const update = contactEmailVerificationUpdateData(verifiedAt);
    const consentedContact = {
        marketingConsentAt: new Date("2026-11-20T12:00:00.000Z"),
        consentSource: "signup-form",
        emailVerifiedAt: null as Date | null,
    };
    const contactWithoutConsent = {
        marketingConsentAt: null as Date | null,
        consentSource: null as string | null,
        emailVerifiedAt: null as Date | null,
    };

    assert.deepEqual(update, { emailVerifiedAt: verifiedAt });
    assert.deepEqual({ ...consentedContact, ...update }, {
        marketingConsentAt: consentedContact.marketingConsentAt,
        consentSource: consentedContact.consentSource,
        emailVerifiedAt: verifiedAt,
    });
    assert.deepEqual({ ...contactWithoutConsent, ...update }, {
        marketingConsentAt: null,
        consentSource: null,
        emailVerifiedAt: verifiedAt,
    });
});

test("verified contacts without marketing consent remain ineligible for campaigns", () => {
    assert.deepEqual(evaluateRecipientEligibility({
        id: "verified-without-consent",
        email: "person@example.invalid",
        source: "manual",
        status: "ACTIVE",
        marketingConsentAt: null,
        emailVerifiedAt: new Date("2026-11-25T12:00:00.000Z"),
        suppressed: false,
    }, "ENFORCE"), {
        eligible: false,
        reason: "NO_MARKETING_CONSENT",
    });
});

test("email changes revoke active challenges and make their tokens inactive", async () => {
    const contactId = "contact-1";
    const now = new Date("2026-11-25T12:00:00.000Z");
    const challenge = {
        expiresAt: new Date(now.getTime() + 60_000),
        usedAt: null as Date | null,
        revokedAt: null as Date | null,
    };

    await revokeActiveContactEmailVerificationChallenges(contactId, now, async (command) => {
        assert.deepEqual(command.where, {
            contactId,
            usedAt: null,
            revokedAt: null,
            expiresAt: { gt: now },
        });
        assert.deepEqual(command.data, { revokedAt: now });
        challenge.revokedAt = command.data.revokedAt;
    });

    assert.equal(isContactEmailVerificationChallengeActive(challenge, now.getTime()), false);
});

test("resending within the cooldown is rejected with a clear message", () => {
    const now = new Date("2026-11-25T12:00:00.000Z");
    const recentChallengeCreatedAt = new Date(now.getTime() - 59_999);

    assert.throws(
        () => assertContactEmailVerificationResendAllowed(recentChallengeCreatedAt, now),
        (error: unknown) =>
            error instanceof Error &&
            "statusCode" in error &&
            error.statusCode === 429 &&
            error.message === "Please wait a moment before resending",
    );
    assert.doesNotThrow(() =>
        assertContactEmailVerificationResendAllowed(new Date(now.getTime() - 60_000), now),
    );
});
