import assert from "node:assert/strict";
import { test } from "node:test";
import status from "http-status";
import { createRequireMailHubOrganization } from "../src/app/middleware/mailHubAccess";

test("user A cannot enter user B organization routes or dashboard", async () => {
    const orgA = "00000000-0000-4000-8000-000000000001";
    const orgB = "00000000-0000-4000-8000-000000000002";
    const memberships = new Set([`user-a:${orgA}`]);
    const middleware = createRequireMailHubOrganization(
        async (userId, organizationId) => memberships.has(`${userId}:${organizationId}`),
    );
    const allowed: Array<string | undefined> = [];
    await middleware(
        { user: { userId: "user-a", accountType: "CUSTOMER", platformRole: null, emailVerified: true } } as never,
        {} as never,
        (error?: unknown) => {
            allowed.push(error === undefined ? "allowed" : "denied");
        },
        orgA,
    );
    assert.deepEqual(allowed, ["allowed"]);

    const denied: Array<number | undefined> = [];
    await middleware(
        { user: { userId: "user-a", accountType: "CUSTOMER", platformRole: null, emailVerified: true } } as never,
        {} as never,
        (error?: unknown) => {
            denied.push(error && typeof error === "object" && "statusCode" in error
                ? (error as { statusCode: number }).statusCode
                : undefined);
        },
        orgB,
    );
    assert.deepEqual(denied, [status.NOT_FOUND]);
});

test("user A MEMBER of a shared organization is denied Mail Hub access", async () => {
    const sharedOrg = "00000000-0000-4000-8000-000000000003";
    const middleware = createRequireMailHubOrganization(
        async (userId, organizationId) => {
            const memberOnly = userId === "user-a" &&
                organizationId === sharedOrg &&
                false;
            return memberOnly;
        },
    );
    const denied: Array<number | undefined> = [];
    await middleware(
        { user: { userId: "user-a", accountType: "CUSTOMER", platformRole: null, emailVerified: true } } as never,
        {} as never,
        (error?: unknown) => {
            denied.push(error && typeof error === "object" && "statusCode" in error
                ? (error as { statusCode: number }).statusCode
                : undefined);
        },
        sharedOrg,
    );
    assert.deepEqual(denied, [status.NOT_FOUND]);
});
