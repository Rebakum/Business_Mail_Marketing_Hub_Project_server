import assert from "node:assert/strict";
import { test } from "node:test";
import {
    assertCampaignWorkerAllowed,
    campaignSendDisposition,
    isCampaignWorkerJobAllowed,
} from "../src/app/module/mailHub/campaignWorkerPolicy";
import { processCampaignOutbox } from "../src/app/module/mailHub/campaignWorkerProcessing";

test("campaign worker sends only while RUNNING and waits while paused or queued", () => {
    assert.equal(campaignSendDisposition("RUNNING"), "send");
    assert.equal(campaignSendDisposition("PAUSED"), "wait");
    assert.equal(campaignSendDisposition("QUEUED"), "wait");
    assert.equal(campaignSendDisposition("SCHEDULED"), "wait");
    assert.equal(campaignSendDisposition("CANCELED"), "stop");
    assert.equal(campaignSendDisposition("COMPLETED"), "stop");
});

test("development and production workers require no recipient allowlist", () => {
    const development = {
        NODE_ENV: "development" as const,
        CAMPAIGN_WORKER_MODE: "embedded" as const,
        MAILHUB_ALLOW_LOCAL_DEV: true,
    };
    assert.doesNotThrow(() => assertCampaignWorkerAllowed(development, "embedded"));

    const production = {
        NODE_ENV: "production" as const,
        CAMPAIGN_WORKER_MODE: "separate" as const,
    };
    assert.doesNotThrow(() => assertCampaignWorkerAllowed(production, "separate"));
    assert.throws(
        () => assertCampaignWorkerAllowed({ ...production, CAMPAIGN_WORKER_MODE: "off" }, "separate"),
        /CAMPAIGN_WORKER_MODE=separate/,
    );
});

test("isolated worker scope rejects every campaign, workspace, or recipient outside its scope", () => {
    const scope = {
        organizationId: "workspace-a",
        campaignIds: new Set(["campaign-a"]),
        recipientIds: new Set(["recipient-a"]),
    };
    assert.equal(isCampaignWorkerJobAllowed(scope, "workspace-a", "campaign-a", null), true);
    assert.equal(isCampaignWorkerJobAllowed(scope, "workspace-a", "campaign-a", "recipient-a"), true);
    assert.equal(isCampaignWorkerJobAllowed(scope, "workspace-b", "campaign-a", "recipient-a"), false);
    assert.equal(isCampaignWorkerJobAllowed(scope, "workspace-a", "campaign-b", null), false);
    assert.equal(isCampaignWorkerJobAllowed(scope, "workspace-a", "campaign-a", "recipient-b"), false);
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

test("any valid consented recipient is allowed by development and production policy", () => {
    for (const config of [
        { NODE_ENV: "development" as const, CAMPAIGN_WORKER_MODE: "embedded" as const, MAILHUB_ALLOW_LOCAL_DEV: true },
        { NODE_ENV: "production" as const, CAMPAIGN_WORKER_MODE: "separate" as const },
    ]) {
        assert.doesNotThrow(() => assertCampaignWorkerAllowed(config, config.CAMPAIGN_WORKER_MODE));
    }
});
