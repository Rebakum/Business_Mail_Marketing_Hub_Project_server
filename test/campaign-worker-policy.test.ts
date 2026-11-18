import assert from "node:assert/strict";
import { test } from "node:test";
import { campaignSendDisposition } from "../src/app/module/mailHub/campaignWorkerPolicy";
import { processCampaignOutbox } from "../src/app/module/mailHub/campaignWorkerProcessing";

test("campaign worker sends only while RUNNING and waits while paused or queued", () => {
    assert.equal(campaignSendDisposition("RUNNING"), "send");
    assert.equal(campaignSendDisposition("PAUSED"), "wait");
    assert.equal(campaignSendDisposition("QUEUED"), "wait");
    assert.equal(campaignSendDisposition("SCHEDULED"), "wait");
    assert.equal(campaignSendDisposition("CANCELED"), "stop");
    assert.equal(campaignSendDisposition("COMPLETED"), "stop");
});

test("campaign outbox jobs dispatch campaigns or process their recipient without sending email", async () => {
    const calls: string[] = [];
    const handlers = {
        async dispatchCampaign(campaignId: string, organizationId: string) {
            calls.push(`dispatch:${organizationId}:${campaignId}`);
        },
        async sendRecipient(recipientId: string, organizationId: string) {
            calls.push(`send:${organizationId}:${recipientId}`);
        },
    };

    await processCampaignOutbox(null, handlers, "org-a");
    await processCampaignOutbox({
        organizationId: "org-a",
        campaignId: "campaign-1",
        recipientId: null,
        type: "DISPATCH_CAMPAIGN",
    }, handlers, "org-a");
    await processCampaignOutbox({
        organizationId: "org-a",
        campaignId: "campaign-1",
        recipientId: "recipient-1",
        type: "SEND_RECIPIENT",
    }, handlers, "org-a");
    await processCampaignOutbox({
        organizationId: "org-b",
        campaignId: "campaign-b",
        recipientId: "recipient-b",
        type: "SEND_RECIPIENT",
    }, handlers, "org-a");
    assert.deepEqual(calls, ["dispatch:org-a:campaign-1", "send:org-a:recipient-1"]);
});
