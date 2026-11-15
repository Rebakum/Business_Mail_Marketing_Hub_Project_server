import assert from "node:assert/strict";
import { test } from "node:test";
import { campaignSendDisposition } from "../src/app/module/mailHub/campaignWorkerPolicy";

test("campaign worker sends only while RUNNING and waits while paused or queued", () => {
    assert.equal(campaignSendDisposition("RUNNING"), "send");
    assert.equal(campaignSendDisposition("PAUSED"), "wait");
    assert.equal(campaignSendDisposition("QUEUED"), "wait");
    assert.equal(campaignSendDisposition("SCHEDULED"), "wait");
    assert.equal(campaignSendDisposition("CANCELED"), "stop");
    assert.equal(campaignSendDisposition("COMPLETED"), "stop");
});
