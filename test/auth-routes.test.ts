import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { once } from "node:events";
import { app } from "../src/app";

let server: ReturnType<typeof app.listen>;
let baseUrl: string;

before(async () => {
    server = app.listen(0);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test HTTP server did not bind to a port");
    baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
    if (server?.listening) {
        server.close();
        await once(server, "close");
    }
});

async function postSeries(path: string, count: number, ip: string) {
    const statuses: number[] = [];
    let lastHeaders: Headers | undefined;
    for (let attempt = 0; attempt < count; attempt += 1) {
        const response = await fetch(`${baseUrl}${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-forwarded-for": ip,
            },
            body: "{}",
        });
        statuses.push(response.status);
        lastHeaders = response.headers;
        await response.arrayBuffer();
    }
    return { statuses, headers: lastHeaders };
}

async function getSeries(path: string, count: number, ip: string) {
    const statuses: number[] = [];
    let lastHeaders: Headers | undefined;
    for (let attempt = 0; attempt < count; attempt += 1) {
        const response = await fetch(`${baseUrl}${path}`, {
            headers: { "x-forwarded-for": ip },
            redirect: "manual",
        });
        statuses.push(response.status);
        lastHeaders = response.headers;
        await response.arrayBuffer();
    }
    return { statuses, headers: lastHeaders };
}

test("health endpoint and custom authentication route limits are wired", async () => {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("x-powered-by"), null);
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");
    assert.equal(health.headers.get("x-frame-options"), "DENY");

    const allowedOrigin = await fetch(`${baseUrl}/health`, {
        headers: { origin: "https://test-frontend.example.invalid" },
    });
    assert.equal(allowedOrigin.status, 200);
    assert.equal(
        allowedOrigin.headers.get("access-control-allow-origin"),
        "https://test-frontend.example.invalid",
    );

    const rejectedOrigin = await fetch(`${baseUrl}/health`, {
        headers: { origin: "https://branch--preview.netlify.app" },
    });
    assert.equal(rejectedOrigin.status, 403);

    const refreshWithoutCookie = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
    });
    assert.equal(refreshWithoutCookie.status, 401);

    const requestId = "00000000-0000-4000-8000-000000000001";
    const meWithoutCookie = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { "X-Request-Id": requestId },
    });
    assert.equal(meWithoutCookie.status, 401);
    assert.equal(meWithoutCookie.headers.get("x-request-id"), requestId);

    const logout = await fetch(`${baseUrl}/api/v1/auth/logout`, { method: "POST" });
    assert.equal(logout.status, 200);

    const login = await postSeries("/api/v1/auth/login", 6, "198.51.100.11");
    assert.deepEqual(login.statuses, [400, 400, 400, 400, 400, 429]);
    assert.ok(Number(login.headers?.get("retry-after")) > 0);
    assert.equal(login.headers?.get("ratelimit-limit"), "5");
    assert.equal(login.headers?.get("ratelimit-remaining"), "0");

    const registration = await postSeries("/api/v1/auth/register", 4, "198.51.100.12");
    assert.deepEqual(registration.statuses, [400, 400, 400, 429]);
    assert.ok(Number(registration.headers?.get("retry-after")) > 0);
    assert.equal(registration.headers?.get("ratelimit-limit"), "3");

    const verification = await postSeries(
        "/api/v1/auth/resend-verification-email",
        4,
        "198.51.100.13",
    );
    assert.deepEqual(verification.statuses, [400, 400, 400, 429]);
});

test("Better Auth endpoint-specific sign-in, sign-up, reset, and verification limits are wired", async () => {
    const endpoints = [
        { path: "/api/auth/sign-in/email", count: 6, max: 5, ip: "198.51.100.21" },
        { path: "/api/auth/request-password-reset", count: 4, max: 3, ip: "198.51.100.23" },
    ];

    for (const endpoint of endpoints) {
        const result = await postSeries(endpoint.path, endpoint.count, endpoint.ip);
        assert.equal(result.statuses.at(-1), 429, `${endpoint.path} should reject excess requests`);
        assert.equal(result.statuses.filter((code) => code === 429).length, 1);
        assert.ok(Number(result.headers?.get("x-retry-after")) > 0);
        assert.deepEqual(result.statuses.slice(0, -1), Array(endpoint.count - 1).fill(400));
    }

    const directVerification = await fetch(`${baseUrl}/api/auth/send-verification-email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "bypass@example.invalid" }),
    });
    await directVerification.arrayBuffer();
    assert.equal(directVerification.status, 404, "verification sends must use the throttled API route");

    const directSignup = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "bypass@example.invalid", password: "irrelevant" }),
    });
    await directSignup.arrayBuffer();
    assert.equal(directSignup.status, 404, "direct Better Auth signup must remain closed");

    const resetCallback = await getSeries(
        "/api/auth/reset-password/test-token",
        11,
        "198.51.100.25",
    );
    assert.equal(resetCallback.statuses.at(-1), 429);
    assert.deepEqual(resetCallback.statuses.slice(0, -1), Array(10).fill(400));
    assert.ok(Number(resetCallback.headers?.get("x-retry-after")) > 0);
});

test("unauthenticated admin route returns 401", async () => {
    const response = await fetch(`${baseUrl}/api/v1/admin/me`);
    await response.arrayBuffer();
    assert.equal(response.status, 401);

    const mailboxResponse = await fetch(
        `${baseUrl}/api/v1/mail-hub/organizations/00000000-0000-4000-8000-000000000001/mailboxes`,
    );
    await mailboxResponse.arrayBuffer();
    assert.equal(mailboxResponse.status, 401);

    const mailboxId = "00000000-0000-4000-8000-000000000003";
    const organizationId = "00000000-0000-4000-8000-000000000001";
    const mailboxOperations = [
        {
            path: `/api/v1/mail-hub/organizations/${organizationId}/mailboxes/${mailboxId}/test-smtp`,
            method: "POST",
        },
        {
            path: `/api/v1/mail-hub/organizations/${organizationId}/mailboxes/${mailboxId}/send`,
            method: "POST",
            body: JSON.stringify({
                to: ["recipient@example.invalid"],
                subject: "Unauthorized",
                text: "This must not be sent.",
            }),
        },
        {
            path: `/api/v1/mail-hub/organizations/${organizationId}/mailboxes/${mailboxId}/folders/INBOX/messages/1/read`,
            method: "PATCH",
        },
        {
            path: `/api/v1/mail-hub/organizations/${organizationId}/mailboxes/${mailboxId}/folders/INBOX/messages/1/unread`,
            method: "PATCH",
        },
        {
            path: `/api/v1/mail-hub/organizations/${organizationId}/mailboxes/${mailboxId}/folders/INBOX/messages/1/move`,
            method: "POST",
            body: JSON.stringify({ destination: "Archive" }),
        },
        {
            path: `/api/v1/mail-hub/organizations/${organizationId}/mailboxes/${mailboxId}/folders/INBOX/messages/1/attachments/0`,
            method: "GET",
        },
        {
            path: `/api/v1/mail-hub/organizations/${organizationId}/mailboxes/${mailboxId}/folders/INBOX/messages/1`,
            method: "DELETE",
        },
    ];

    for (const operation of mailboxOperations) {
        const response = await fetch(`${baseUrl}${operation.path}`, {
            method: operation.method,
            ...(operation.body
                ? {
                    headers: { "content-type": "application/json" },
                    body: operation.body,
                }
                : {}),
        });
        await response.arrayBuffer();
        assert.equal(response.status, 401, `${operation.method} ${operation.path} must require authentication`);
    }

    const inboxResponse = await fetch(
        `${baseUrl}/api/v1/mail-hub/organizations/00000000-0000-4000-8000-000000000001/mailboxes/00000000-0000-4000-8000-000000000003/folders/INBOX/messages`,
    );
    await inboxResponse.arrayBuffer();
    assert.equal(inboxResponse.status, 401);
});
