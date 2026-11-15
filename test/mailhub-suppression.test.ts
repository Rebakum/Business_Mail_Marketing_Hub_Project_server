import assert from "node:assert/strict";
import { test } from "node:test";
import {
    suppressionInputSchema,
    suppressionListQuerySchema,
    suppressionRemovalSchema,
} from "../src/app/module/mailHub/mailMarketing.validation";

test("suppression filters validate search, reason, and bounded cursor pages", () => {
    assert.deepEqual(suppressionListQuerySchema.parse({ reason: "INVALID", search: " user@example.com " }), {
        limit: 50,
        search: "user@example.com",
        reason: "INVALID",
    });
    assert.equal(suppressionListQuerySchema.safeParse({ limit: 101 }).success, false);
});

test("manual suppression accepts normalized address and documented reasons", () => {
    const result = suppressionInputSchema.parse({
        email: " Person@Example.com ",
        reason: "MANUAL",
        source: "support request",
    });
    assert.equal(result.email, "person@example.com");
    assert.equal(result.reason, "MANUAL");
    assert.equal(suppressionInputSchema.safeParse({ email: "x@example.com", reason: "UNKNOWN" }).success, false);
});

test("unsubscribe suppression removal requires a re-opt-in confirmation and note", () => {
    assert.equal(suppressionRemovalSchema.safeParse({}).success, true);
    assert.equal(suppressionRemovalSchema.safeParse({ reOptedIn: true }).success, false);
    assert.equal(suppressionRemovalSchema.safeParse({ reOptedIn: true, note: " " }).success, false);
    assert.deepEqual(
        suppressionRemovalSchema.parse({ reOptedIn: true, note: "Confirmed through the updated signup form." }),
        { reOptedIn: true, note: "Confirmed through the updated signup form." },
    );
});
