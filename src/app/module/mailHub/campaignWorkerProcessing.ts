export interface CampaignOutboxJob {
    organizationId: string;
    campaignId: string;
    recipientId: string | null;
    type: string;
}

export interface CampaignOutboxHandlers {
    dispatchCampaign(campaignId: string, organizationId: string): Promise<void>;
    sendRecipient(recipientId: string, organizationId: string): Promise<void>;
}


export async function processCampaignOutbox(
    outbox: CampaignOutboxJob | null,
    handlers: CampaignOutboxHandlers,
    expectedOrganizationId: string,
): Promise<void> {
    if (!outbox || outbox.organizationId !== expectedOrganizationId) return;
    if (outbox.type === "DISPATCH_CAMPAIGN") {
        await handlers.dispatchCampaign(outbox.campaignId, outbox.organizationId);
        return;
    }
    if (outbox.recipientId) {
        await handlers.sendRecipient(outbox.recipientId, outbox.organizationId);
    }
}
