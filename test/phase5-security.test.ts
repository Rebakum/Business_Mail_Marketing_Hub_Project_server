import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { AccountType, UserStatus } from "../prisma/generated/prisma/enums";
import { createAllowedOrigins, createOriginGuard } from "../src/app/lib/corsPolicy";
import { createReadinessHandler, createStartupGate, healthHandler } from "../src/app/lib/health";
import { initializeServer } from "../src/app/lib/startup";
import { createToken, vefiryToken } from "../src/app/utils/jwt";
import { createTokenLifecycle } from "../src/app/lib/tokenLifecycle";

const user = {
    id: "synthetic-user",
    email: "owner@example.invalid",
    accountType: AccountType.CUSTOMER,
    platformRole: null,
    status: UserStatus.ACTIVE,
    isDeleted: false,
};

function createMemoryTokenLifecycle() {
    let active = true;
    let grant: { id: string; value: string; expiresAt: Date } | null = null;
    const session = {
        id: "synthetic-session",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        user,
    };

    const lifecycle = createTokenLifecycle({
        accessSecret: "phase5-access-secret",
        refreshSecret: "phase5-refresh-secret",
        accessExpiresIn: "5m",
        refreshExpiresIn: "30m",
        findSession: async (id) => active && id === session.id ? session : null,
        findGrant: async (id) => active && id === session.id ? grant : null,
        createGrant: async (_id, value, expiresAt) => {
            grant = { id: "synthetic-grant", value, expiresAt };
        },
        rotateGrant: async (id, oldValue, newValue, expiresAt) => {
            if (!active || !grant || id !== grant.id || oldValue !== grant.value) return false;
            grant = { ...grant, value: newValue, expiresAt };
            return true;
        },
        revokeSession: async (id) => {
            if (id === session.id) {
                active = false;
                grant = null;
            }
        },
    });

    return {
        lifecycle,
        isActive: () => active,
    };
}

function invokeHandler(
    handler: (req: Request, res: Response, next: (error?: unknown) => void) => unknown,
    request: Partial<Request> = {},
) {
    let statusCode = 200;
    let body: unknown;
    let nextError: unknown;
    let nextCalls = 0;
    const response = {
        status(code: number) {
            statusCode = code;
            return this;
        },
        json(value: unknown) {
            body = value;
            return this;
        },
    } as Response;
    const result = handler(
        request as Request,
        response,
        (error?: unknown) => {
            nextCalls += 1;
            nextError = error;
        },
    );
    return Promise.resolve(result).then(() => ({ statusCode, body, nextError, nextCalls }));
}

test("production CORS allows only configured origins and development keeps localhost", async () => {
    const productionOrigins = createAllowedOrigins({
        nodeEnv: "production",
        frontendUrl: "https://frontend.example.invalid",
        configuredOrigins: "https://frontend.example.invalid,https://admin.example.invalid",
    });
    assert.deepEqual(productionOrigins, [
        "https://frontend.example.invalid",
        "https://admin.example.invalid",
    ]);
    assert.equal(productionOrigins.includes("http://localhost:3000"), false);
    assert.throws(() => createAllowedOrigins({
        nodeEnv: "production",
        frontendUrl: "https://frontend.example.invalid",
        configuredOrigins: "http://localhost:3000",
    }));

    const developmentOrigins = createAllowedOrigins({
        nodeEnv: "development",
        frontendUrl: "http://localhost:3000",
    });
    assert.ok(developmentOrigins.includes("http://localhost:3000"));
    assert.ok(developmentOrigins.includes("http://127.0.0.1:3000"));

    const guard = createOriginGuard(productionOrigins);
    const allowedRequest = Object.create({
        get: () => "https://admin.example.invalid",
    }) as Request;
    const allowed = await invokeHandler(guard, allowedRequest);
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.nextError, undefined);
    assert.equal(allowed.nextCalls, 1);

    const deniedRequest = Object.create({
        get: () => "https://branch--preview.netlify.app",
    }) as Request;
    const denied = await invokeHandler(guard, deniedRequest);
    assert.equal(denied.statusCode, 403);
    assert.deepEqual(denied.body, {
        success: false,
        error: { code: "ORIGIN_NOT_ALLOWED", message: "Origin is not allowed" },
    });
    assert.equal(denied.nextCalls, 0);

    const cookieMutation = Object.assign(Object.create({
        get: (name: string) => name === "origin" ? undefined : undefined,
    }), {
        method: "POST",
        path: "/api/v1/mail-hub/organizations/org/settings",
        headers: { cookie: "accessToken=synthetic" },
    }) as Request;
    const missingOrigin = await invokeHandler(guard, cookieMutation);
    assert.equal(missingOrigin.statusCode, 403);

    const refererMutation = Object.assign(Object.create({
        get: (name: string) => name === "referer" ? "https://admin.example.invalid/settings" : undefined,
    }), {
        method: "PATCH",
        path: "/api/v1/mail-hub/organizations/org/settings",
        headers: { cookie: "accessToken=synthetic" },
    }) as Request;
    const allowedReferer = await invokeHandler(guard, refererMutation);
    assert.equal(allowedReferer.statusCode, 200);
    assert.equal(allowedReferer.nextCalls, 1);

    const missingPublicOrigin = Object.assign(Object.create({
        get: () => undefined,
    }), {
        method: "POST",
        path: "/api/v1/mail-hub/unsubscribe",
        headers: {},
    }) as Request;
    const publicUnsubscribe = await invokeHandler(guard, missingPublicOrigin);
    assert.equal(publicUnsubscribe.statusCode, 200);
    assert.equal(publicUnsubscribe.nextCalls, 1);

    const localOrigins = createAllowedOrigins({
        nodeEnv: "development",
        frontendUrl: "http://localhost:3000",
    });
    const localGuard = createOriginGuard(localOrigins);
    const localRequest = Object.create({
        get: () => "http://localhost:3000",
    }) as Request;
    Object.assign(localRequest, { method: "POST", path: "/", headers: {} });
    assert.equal((await invokeHandler(localGuard, localRequest)).statusCode, 200);
});

test("refresh tokens are verified, rotated, and rejected on reuse or after revocation", async () => {
    const { lifecycle, isActive } = createMemoryTokenLifecycle();
    const original = await lifecycle.issue("synthetic-session");
    const originalClaims = vefiryToken(original.refreshToken, "phase5-refresh-secret");
    assert.equal(originalClaims.success, true);

    const rotated = await lifecycle.refresh(original.refreshToken);
    assert.notEqual(rotated.accessToken, original.accessToken);
    assert.notEqual(rotated.refreshToken, original.refreshToken);

    await assert.rejects(() => lifecycle.refresh(original.refreshToken), { statusCode: 401 });
    assert.equal(isActive(), false);
    await assert.rejects(() => lifecycle.refresh(rotated.refreshToken), { statusCode: 401 });

    const second = createMemoryTokenLifecycle();
    const tokenPair = await second.lifecycle.issue("synthetic-session");
    await second.lifecycle.revokeFromTokens([
        { token: tokenPair.accessToken, type: "access" },
        { token: tokenPair.refreshToken, type: "refresh" },
    ]);
    assert.equal(second.isActive(), false);
    await assert.rejects(() => second.lifecycle.refresh(tokenPair.refreshToken), { statusCode: 401 });
});

test("refresh rejects tokens with the wrong signature or token purpose", async () => {
    const { lifecycle, isActive } = createMemoryTokenLifecycle();
    const wrongSignature = createToken(
        { userId: user.id, sessionId: "synthetic-session", tokenType: "refresh", jti: "wrong-key" },
        "untrusted-key",
        { expiresIn: "5m" },
    );
    const wrongPurpose = createToken(
        { userId: user.id, sessionId: "synthetic-session", tokenType: "access", jti: "not-refresh" },
        "phase5-refresh-secret",
        { expiresIn: "5m" },
    );
    const expired = createToken(
        { userId: user.id, sessionId: "synthetic-session", tokenType: "refresh", jti: "expired" },
        "phase5-refresh-secret",
        { expiresIn: -1 },
    );

    await assert.rejects(() => lifecycle.refresh(wrongSignature), { statusCode: 401 });
    await assert.rejects(() => lifecycle.refresh(wrongPurpose), { statusCode: 401 });
    await assert.rejects(() => lifecycle.refresh(expired), { statusCode: 401 });
    assert.equal(isActive(), true);
});

test("health stays process-only and readiness returns 503 when the database check fails", async () => {
    let healthStatus = 0;
    let healthBody: unknown;
    healthHandler({} as Request, {
        status(code: number) {
            healthStatus = code;
            return this;
        },
        json(body: unknown) {
            healthBody = body;
            return this;
        },
    } as Response);
    assert.equal(healthStatus, 200);
    assert.deepEqual(healthBody, { status: "ok" });

    const ready = createReadinessHandler(async () => 1);
    const readyResult = await invokeHandler(ready);
    assert.equal(readyResult.statusCode, 200);
    assert.deepEqual(readyResult.body, { status: "ready" });

    let readinessLog: unknown;
    const unavailable = createReadinessHandler(async () => {
        throw new Error("Synthetic database failure with a secret-free message");
    }, {
        error(details) {
            readinessLog = details;
        },
    });
    const unavailableResult = await invokeHandler(unavailable);
    assert.equal(unavailableResult.statusCode, 503);
    assert.deepEqual(unavailableResult.body, {
        status: "unavailable",
        error: "Required dependency is unavailable",
    });
    assert.deepEqual(readinessLog, {
        errorName: "Error",
        errorCode: undefined,
    });
});

test("startup gate returns 503 until required initialization completes", async () => {
    let ready = false;
    const gate = createStartupGate(() => ready);
    const starting = await invokeHandler(gate);
    assert.equal(starting.statusCode, 503);
    assert.deepEqual(starting.body, {
        status: "unavailable",
        error: "Server is starting",
    });
    assert.equal(starting.nextCalls, 0);

    ready = true;
    const initialized = await invokeHandler(gate);
    assert.equal(initialized.nextCalls, 1);
});

test("startup binds before dependency initialization and logs sanitized initialization failures", async () => {
    const calls: string[] = [];
    let listenCalled = false;
    let logged: unknown;
    const logger = {
        error(details: unknown) {
            logged = details;
        },
    };

    await assert.rejects(
        () => initializeServer(
            () => {
                calls.push("listen");
                listenCalled = true;
            },
            async () => {
                calls.push("initialize");
                const error = new Error("synthetic secret-bearing database URL");
                error.name = "SyntheticDatabaseError";
                throw error;
            },
            logger,
        ),
        /synthetic secret-bearing database URL/,
    );
    assert.equal(listenCalled, true);
    assert.deepEqual(calls, ["listen", "initialize"]);
    assert.deepEqual(logged, {
        errorName: "SyntheticDatabaseError",
        errorCode: undefined,
    });
});

test("startup initialization does not run if the HTTP listener fails", async () => {
    let initializeCalled = false;
    await assert.rejects(
        () => initializeServer(
            () => {
                throw new Error("listener failed");
            },
            async () => {
                initializeCalled = true;
            },
            { error() {} },
        ),
        /listener failed/,
    );
    assert.equal(initializeCalled, false);
});
