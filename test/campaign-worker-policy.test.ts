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
        async dispatchCampaign(campaignId: string) {
            calls.push(`dispatch:${campaignId}`);
        },
        async sendRecipient(recipientId: string) {
            calls.push(`send:${recipientId}`);
        },
    };

    await processCampaignOutbox(null, handlers);
    await processCampaignOutbox({
        campaignId: "campaign-1",
        recipientId: null,
        type: "DISPATCH_CAMPAIGN",
    }, handlers);
    await processCampaignOutbox({
        campaignId: "campaign-1",
        recipientId: "recipient-1",
        type: "SEND_RECIPIENT",
    }, handlers);
    assert.deepEqual(calls, ["dispatch:campaign-1", "send:recipient-1"]);
});
