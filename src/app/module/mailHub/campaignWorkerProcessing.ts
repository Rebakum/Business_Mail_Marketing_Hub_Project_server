export interface CampaignOutboxJob {
    campaignId: string;
    recipientId: string | null;
    type: string;
}

export interface CampaignOutboxHandlers {
    dispatchCampaign(campaignId: string): Promise<void>;
    sendRecipient(recipientId: string): Promise<void>;
}

export async function processCampaignOutbox(
    outbox: CampaignOutboxJob | null,
    handlers: CampaignOutboxHandlers,
): Promise<void> {
    if (!outbox) return;
    if (outbox.type === "DISPATCH_CAMPAIGN") {
        await handlers.dispatchCampaign(outbox.campaignId);
        return;
    }
    if (outbox.recipientId) await handlers.sendRecipient(outbox.recipientId);
}
