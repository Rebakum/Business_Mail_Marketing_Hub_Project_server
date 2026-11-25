import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { marketingEmailSchema } from "./mailMarketing.validation";
import type { VerificationMode } from "./mailHubSettings.validation";

export interface CampaignSnapshotContact {
    id: string;
    email: string;
    source: string | null;
    status: string;
    marketingConsentAt: Date | null;
    emailVerifiedAt: Date | null;
    suppressed: boolean;
}

export const RECIPIENT_ELIGIBILITY_REASONS = [
    "NO_MARKETING_CONSENT",
    "SUPPRESSED",
    "INVALID_EMAIL_FORMAT",
    "CONTACT_INACTIVE",
    "EMAIL_NOT_VERIFIED",
] as const;

export type RecipientEligibilityReason = typeof RECIPIENT_ELIGIBILITY_REASONS[number];
export type RecipientEligibilityBreakdown = Record<RecipientEligibilityReason, number>;

export interface CampaignSnapshotTransaction {
    countTargetContacts(): Promise<number>;
    findTargetContacts(cursor: string | undefined, limit: number): Promise<CampaignSnapshotContact[]>;
    createRecipients(contacts: CampaignSnapshotContact[]): Promise<Array<{ id: string }>>;
    enqueueRecipients(recipientIds: string[]): Promise<void>;
    setSkippedCount(count: number): Promise<void>;
}

export const CAMPAIGN_SNAPSHOT_BATCH_SIZE = 500;

export function isValidCampaignEmail(email: string): boolean {
    return marketingEmailSchema.safeParse(email).success;
}

export function normalizeContactSource(source: string | null | undefined): "MANUAL" | "CSV_IMPORT" | "WEBSITE_SIGNUP" {
    switch (source?.trim().toLowerCase()) {
        case "csv-import":
            return "CSV_IMPORT";
        case "website-signup":
            return "WEBSITE_SIGNUP";
        case "manual":
        default:
            return "MANUAL";
    }
}

export function isContactVerificationRequired(
    source: string | null | undefined,
    verificationMode: VerificationMode,
): boolean {
    return normalizeContactSource(source) === "WEBSITE_SIGNUP" || verificationMode === "ENFORCE";
}

export function evaluateRecipientEligibility(
    contact: CampaignSnapshotContact,
    verificationMode: VerificationMode,
): { eligible: true } | { eligible: false; reason: RecipientEligibilityReason } {
    if (
        contact.status === "UNSUBSCRIBED" ||
        contact.status === "SUPPRESSED" ||
        contact.suppressed
    ) {
        return { eligible: false, reason: "SUPPRESSED" };
    }
    if (contact.status !== "ACTIVE") {
        return { eligible: false, reason: "CONTACT_INACTIVE" };
    }
    if (!contact.marketingConsentAt) {
        return { eligible: false, reason: "NO_MARKETING_CONSENT" };
    }
    if (!isValidCampaignEmail(contact.email)) {
        return { eligible: false, reason: "INVALID_EMAIL_FORMAT" };
    }
    if (isContactVerificationRequired(contact.source, verificationMode) && !contact.emailVerifiedAt) {
        return { eligible: false, reason: "EMAIL_NOT_VERIFIED" };
    }
    return { eligible: true };
}

export function emptyRecipientEligibilityBreakdown(): RecipientEligibilityBreakdown {
    return {
        NO_MARKETING_CONSENT: 0,
        SUPPRESSED: 0,
        INVALID_EMAIL_FORMAT: 0,
        CONTACT_INACTIVE: 0,
        EMAIL_NOT_VERIFIED: 0,
    };
}

export function isCampaignRecipientSubjectToEmailVerification(
    queuedAt: Date | null,
    requiredFrom: Date | null,
): boolean {
    return queuedAt !== null &&
        requiredFrom !== null &&
        queuedAt.getTime() >= requiredFrom.getTime();
}

export async function createCampaignSnapshot(
    transaction: CampaignSnapshotTransaction,
    verificationMode: VerificationMode,
): Promise<{ eligibleRecipients: number; skippedRecipients: number }> {
    const targetCount = await transaction.countTargetContacts();
    let cursor: string | undefined;
    let eligibleRecipients = 0;

    while (true) {
        const contacts = await transaction.findTargetContacts(cursor, CAMPAIGN_SNAPSHOT_BATCH_SIZE);
        if (contacts.length === 0) break;

        const eligible = contacts.filter((contact) =>
            evaluateRecipientEligibility(contact, verificationMode).eligible,
        );
        if (eligible.length > 0) {
            const recipients = await transaction.createRecipients(eligible);
            if (recipients.length > 0) {
                await transaction.enqueueRecipients(recipients.map(({ id }) => id));
                eligibleRecipients += recipients.length;
            }
        }

        cursor = contacts[contacts.length - 1].id;
        if (contacts.length < CAMPAIGN_SNAPSHOT_BATCH_SIZE) break;
    }

    if (eligibleRecipients === 0) {
        throw new AppError(
            status.CONFLICT,
            "Campaign has no eligible recipients. Ensure selected-list contacts meet the organization's eligibility policy.",
        );
    }

    const skippedRecipients = Math.max(0, targetCount - eligibleRecipients);
    await transaction.setSkippedCount(skippedRecipients);
    return { eligibleRecipients, skippedRecipients };
}
