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
    if (!address || typeof address === "string") {
        throw new Error("Test HTTP server did not bind to a port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
    if (server?.listening) {
        server.close();
        await once(server, "close");
    }
});

test("mailbox DELETE rejects a missing access cookie before mailbox authorization", async () => {
    const response = await fetch(
        `${baseUrl}/api/v1/mail-hub/organizations/00000000-0000-4000-8000-000000000001/mailboxes/00000000-0000-4000-8000-000000000002`,
        { method: "DELETE" },
    );
    const body = await response.json() as {
        success: boolean;
        error: { code: string; message: string };
    };

    assert.equal(response.status, 401);
    assert.equal(body.success, false);
    assert.equal(body.error.code, "UNAUTHORIZED");
    assert.equal(body.error.message, "Unauthorized access! Please log in.");
});

test("campaign test email rejects an unauthenticated request", async () => {
    const response = await fetch(
        `${baseUrl}/api/v1/mail-hub/organizations/00000000-0000-4000-8000-000000000001/campaigns/00000000-0000-4000-8000-000000000002/test`,
        {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ to: "admin@example.invalid" }),
        },
    );
    const body = await response.json() as {
        success: boolean;
        error: { code: string };
    };

    assert.equal(response.status, 401);
    assert.equal(body.success, false);
    assert.equal(body.error.code, "UNAUTHORIZED");
});

test("campaign detail and retry routes reject unauthenticated requests", async () => {
    const root = `${baseUrl}/api/v1/mail-hub/organizations/00000000-0000-4000-8000-000000000001/campaigns/00000000-0000-4000-8000-000000000002`;
    const requests: Array<{ url: string; method: string }> = [
        { url: `${root}/recipients`, method: "GET" },
        { url: `${root}/summary`, method: "GET" },
        { url: `${root}/retry-failed`, method: "POST" },
    ];

    for (const request of requests) {
        const response = await fetch(request.url, {
            method: request.method,
            ...(request.method === "POST"
                ? { headers: { "content-type": "application/json" }, body: "{}" }
                : {}),
        });
        const body = await response.json() as { success: boolean; error: { code: string } };
        assert.equal(response.status, 401);
        assert.equal(body.success, false);
        assert.equal(body.error.code, "UNAUTHORIZED");
    }
});
