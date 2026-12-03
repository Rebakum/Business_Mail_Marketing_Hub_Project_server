import { randomUUID } from "node:crypto";
import type { CampaignEmailResult } from "./campaignEmailProvider";

export type CampaignSubmissionOutcome = "accepted" | "rejected" | "unknown";

export function createCampaignSubmissionMessageId(): string {
    return `<campaign-${randomUUID()}@mailhub.invalid>`;
}

export function classifyCampaignSubmissionResult(
    result: unknown,
    recipient: string,
    expectedMessageId: string,
): CampaignSubmissionOutcome {
    if (!result || typeof result !== "object") return "unknown";
    const candidate = result as Partial<CampaignEmailResult>;
    if (
        !Array.isArray(candidate.acceptedRecipients) ||
        !Array.isArray(candidate.rejectedRecipients) ||
        !candidate.acceptedRecipients.every((value) => typeof value === "string") ||
        !candidate.rejectedRecipients.every((value) => typeof value === "string") ||
        typeof candidate.acceptedCount !== "number" ||
        typeof candidate.rejectedCount !== "number" ||
        !Number.isInteger(candidate.acceptedCount) ||
        !Number.isInteger(candidate.rejectedCount) ||
        candidate.acceptedCount !== candidate.acceptedRecipients.length ||
        candidate.rejectedCount !== candidate.rejectedRecipients.length
    ) return "unknown";

    const accepted = candidate.acceptedRecipients.map((value) => value.trim().toLowerCase());
    const rejected = candidate.rejectedRecipients.map((value) => value.trim().toLowerCase());
    const expectedRecipient = recipient.trim().toLowerCase();
    let evidenceOutcome: CampaignSubmissionOutcome = "unknown";
    if (
        candidate.messageId === expectedMessageId &&
        accepted.length === 1 &&
        accepted[0] === expectedRecipient &&
        rejected.length === 0
    ) evidenceOutcome = "accepted";
    if (
        (candidate.messageId === null || typeof candidate.messageId === "string") &&
        accepted.length === 0 &&
        rejected.length === 1 &&
        rejected[0] === expectedRecipient
    ) evidenceOutcome = "rejected";

    if (
        candidate.outcome !== undefined &&
        candidate.outcome !== evidenceOutcome
    ) return "unknown";

    return evidenceOutcome;
}

export function acceptedCampaignSubmissionTimestamp(
    outcome: CampaignSubmissionOutcome,
    responseReceivedAt: Date,
): Date | null {
    return outcome === "accepted" ? responseReceivedAt : null;
}
