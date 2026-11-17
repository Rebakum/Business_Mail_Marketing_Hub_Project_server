import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { marketingEmailSchema } from "./mailMarketing.validation";

export interface CampaignSnapshotContact {
    id: string;
    email: string;
    status: string;
    marketingConsentAt: Date | null;
    suppressed: boolean;
}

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

export function isEligibleCampaignContact(contact: CampaignSnapshotContact): boolean {
    return contact.status === "ACTIVE" &&
        contact.marketingConsentAt !== null &&
        !contact.suppressed &&
        isValidCampaignEmail(contact.email);
}

export async function createCampaignSnapshot(
    transaction: CampaignSnapshotTransaction,
): Promise<{ eligibleRecipients: number; skippedRecipients: number }> {
    const targetCount = await transaction.countTargetContacts();
    let cursor: string | undefined;
    let eligibleRecipients = 0;

    while (true) {
        const contacts = await transaction.findTargetContacts(cursor, CAMPAIGN_SNAPSHOT_BATCH_SIZE);
        if (contacts.length === 0) break;

        const eligible = contacts.filter(isEligibleCampaignContact);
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
            "Campaign has no eligible recipients. Ensure selected-list contacts have valid email addresses, active marketing consent, and no suppression.",
        );
    }

    const skippedRecipients = Math.max(0, targetCount - eligibleRecipients);
    await transaction.setSkippedCount(skippedRecipients);
    return { eligibleRecipients, skippedRecipients };
}
