import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
    acceptedCampaignSubmissionTimestamp,
    classifyCampaignSubmissionResult,
} from "../src/app/module/mailHub/campaignSmtpSubmission";

const schema = readFileSync(resolve(__dirname, "../prisma/schema/enums.prisma"), "utf8");
const originalEnumsMigration = readFileSync(
    resolve(__dirname, "../prisma/migrations/20261128235545_campaign_delivery_events/migration.sql"),
    "utf8",
);
const appendEnumsMigration = readFileSync(
    resolve(__dirname, "../prisma/migrations/20261203202040_delivery_evidence_timeline/migration.sql"),
    "utf8",
);

test("confirmed SMTP acceptance uses the response observation timestamp", () => {
    const responseReceivedAt = new Date("2026-12-03T10:00:00.000Z");
    const outcome = classifyCampaignSubmissionResult({
        messageId: "<campaign-1@mailhub.invalid>",
        acceptedRecipients: ["recipient@example.invalid"],
        rejectedRecipients: [],
        acceptedCount: 1,
        rejectedCount: 0,
        outcome: "accepted",
    }, "recipient@example.invalid", "<campaign-1@mailhub.invalid>");
    const submittedAt = acceptedCampaignSubmissionTimestamp(outcome, responseReceivedAt);

    assert.equal(outcome, "accepted");
    assert.equal(submittedAt, responseReceivedAt);
});

test("SMTP rejection does not produce a submission timestamp", () => {
    const outcome = classifyCampaignSubmissionResult({
        messageId: null,
        acceptedRecipients: [],
        rejectedRecipients: ["recipient@example.invalid"],
        acceptedCount: 0,
        rejectedCount: 1,
        outcome: "rejected",
    }, "recipient@example.invalid", "<campaign-1@mailhub.invalid>");

    assert.equal(outcome, "rejected");
    assert.equal(acceptedCampaignSubmissionTimestamp(outcome, new Date()), null);
});

test("connection failures without a provider result do not produce a submission timestamp", () => {
    assert.equal(classifyCampaignSubmissionResult(
        null,
        "recipient@example.invalid",
        "<campaign-1@mailhub.invalid>",
    ), "unknown");
    assert.equal(acceptedCampaignSubmissionTimestamp("unknown", new Date()), null);
});

test("mixed acceptance and rejection results remain unknown", () => {
    assert.equal(classifyCampaignSubmissionResult({
        messageId: "<campaign-1@mailhub.invalid>",
        acceptedRecipients: ["recipient@example.invalid"],
        rejectedRecipients: ["recipient@example.invalid"],
        acceptedCount: 1,
        rejectedCount: 1,
        outcome: "accepted",
    }, "recipient@example.invalid", "<campaign-1@mailhub.invalid>"), "unknown");
});

test("empty, malformed, missing, and contradictory provider results remain unknown", () => {
    const expectedMessageId = "<campaign-1@mailhub.invalid>";
    for (const result of [
        {},
        { outcome: "accepted", acceptedRecipients: [], rejectedRecipients: [] },
        {
            outcome: "accepted",
            messageId: expectedMessageId,
            acceptedCount: 0,
            rejectedCount: 0,
            acceptedRecipients: ["recipient@example.invalid"],
            rejectedRecipients: [],
        },
        {
            outcome: "accepted",
            messageId: "<different@mailhub.invalid>",
            acceptedCount: 1,
            rejectedCount: 0,
            acceptedRecipients: ["recipient@example.invalid"],
            rejectedRecipients: [],
        },
        {
            outcome: "rejected",
            messageId: expectedMessageId,
            acceptedCount: 1,
            rejectedCount: 1,
            acceptedRecipients: ["recipient@example.invalid"],
            rejectedRecipients: ["recipient@example.invalid"],
        },
    ]) {
        assert.equal(
            classifyCampaignSubmissionResult(result, "recipient@example.invalid", expectedMessageId),
            "unknown",
        );
    }
});

function prismaEnumValues(enumName: string): string[] {
    const declaration = schema.match(new RegExp(`enum\\s+${enumName}\\s*\\{([^}]*)\\}`));
    assert.ok(declaration, `Missing Prisma enum ${enumName}`);
    return declaration[1]
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^[A-Z][A-Z0-9_]*$/.test(line));
}

function originalSqlEnumValues(enumName: string): string[] {
    const escapedName = enumName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const declaration = originalEnumsMigration.match(
        new RegExp(`CREATE TYPE "${escapedName}" AS ENUM \\(([\\s\\S]*?)\\);`),
    );
    assert.ok(declaration, `Missing original SQL enum ${enumName}`);
    return Array.from(declaration[1].matchAll(/'([^']+)'/g), (match) => match[1]);
}

function appendedSqlEnumValues(enumName: string): string[] {
    const escapedName = enumName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const statements = new RegExp(
        `ALTER TYPE "${escapedName}" ADD VALUE IF NOT EXISTS '([^']+)';`,
        "g",
    );
    return Array.from(appendEnumsMigration.matchAll(statements), (match) => match[1]);
}

test("Prisma delivery enum order preserves existing values and appends migration values", () => {
    for (const enumName of [
        "CampaignDeliveryStatus",
        "CampaignDeliveryEventSource",
        "CampaignDeliveryEventType",
    ]) {
        assert.deepEqual(
            prismaEnumValues(enumName),
            [...originalSqlEnumValues(enumName), ...appendedSqlEnumValues(enumName)],
            enumName,
        );
    }
});
