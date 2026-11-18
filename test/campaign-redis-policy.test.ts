import assert from "node:assert/strict";
import { test } from "node:test";
import {
    campaignRedisRetryDelay,
    createRedisUnavailableReporter,
    isRedisUnavailableError,
} from "../src/app/module/mailHub/campaignRedisPolicy";

test("Redis unavailability is detected through AggregateError causes", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    assert.equal(isRedisUnavailableError(new AggregateError([refused])), true);
    assert.equal(isRedisUnavailableError(new Error("unrelated failure")), false);
});

test("development Redis retries use capped exponential backoff", () => {
    assert.deepEqual(
        [1, 2, 3, 4, 5, 6, 7].map(campaignRedisRetryDelay),
        [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
    );
});

test("Redis outage warning is emitted once until recovery in every runtime mode", () => {
    const warnings: string[] = [];
    const reporter = createRedisUnavailableReporter({
        warn: (message) => warnings.push(message),
    });
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

    assert.equal(reporter.report(new AggregateError([refused])), true);
    assert.equal(reporter.report(new AggregateError([refused])), true);
    assert.deepEqual(warnings, ["Redis unavailable; campaign worker will reconnect with backoff."]);

    reporter.markReady();
    reporter.report(refused);
    assert.equal(warnings.length, 2);
});
