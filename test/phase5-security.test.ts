import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { AccountType, PlatformRole, UserStatus } from "../prisma/generated/prisma/enums";
import { createAllowedOrigins, createOriginGuard } from "../src/app/lib/corsPolicy";
import { createReadinessHandler, healthHandler } from "../src/app/lib/health";
import { createSuperAdminProvisioner } from "../src/app/scripts/seedSuperAdmin";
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

test("Super Admin provisioning refuses unverified accounts and requires the matching password", async () => {
    let verificationCalls = 0;
    let promotionCalls = 0;
    const provision = createSuperAdminProvisioner({
        findUser: async () => ({
            id: "account-1",
            emailVerified: false,
            isDeleted: false,
            status: UserStatus.ACTIVE,
            platformRole: null,
        }),
        verifyCredentials: async () => {
            verificationCalls += 1;
            return { userId: "account-1", sessionToken: "temporary-session" };
        },
        promoteVerifiedUser: async () => {
            promotionCalls += 1;
            return true;
        },
        revokeTemporarySession: async () => {},
    });

    await assert.rejects(() => provision("target@example.invalid", "synthetic-password"));
    assert.equal(verificationCalls, 0);
    assert.equal(promotionCalls, 0);

    const verifiedAccountProvision = createSuperAdminProvisioner({
        findUser: async () => ({
            id: "account-1",
            emailVerified: true,
            isDeleted: false,
            status: UserStatus.ACTIVE,
            platformRole: null,
        }),
        verifyCredentials: async () => {
            throw new Error("Invalid credentials");
        },
        promoteVerifiedUser: async () => {
            promotionCalls += 1;
            return true;
        },
        revokeTemporarySession: async () => {},
    });

    await assert.rejects(
        () => verifiedAccountProvision("target@example.invalid", "wrong-password"),
        /Invalid credentials/,
    );
    assert.equal(promotionCalls, 0);
});

test("Super Admin provisioning promotes only after verified credentials and preserves existing admins", async () => {
    let promotedId = "";
    let revokedSession = "";
    const provision = createSuperAdminProvisioner({
        findUser: async () => ({
            id: "account-2",
            emailVerified: true,
            isDeleted: false,
            status: UserStatus.ACTIVE,
            platformRole: null,
        }),
        verifyCredentials: async (_email, password) => {
            assert.equal(password, "correct-synthetic-password");
            return { userId: "account-2", sessionToken: "temporary-session" };
        },
        promoteVerifiedUser: async (id) => {
            promotedId = id;
            return true;
        },
        revokeTemporarySession: async (token) => {
            revokedSession = token;
        },
    });

    assert.equal(
        await provision("TARGET@example.invalid", "correct-synthetic-password"),
        "provisioned",
    );
    assert.equal(promotedId, "account-2");
    assert.equal(revokedSession, "temporary-session");

    const existingAdminProvision = createSuperAdminProvisioner({
        findUser: async () => ({
            id: "existing-admin",
            emailVerified: false,
            isDeleted: false,
            status: UserStatus.ACTIVE,
            platformRole: PlatformRole.SUPER_ADMIN,
        }),
        verifyCredentials: async () => {
            throw new Error("Must not re-provision an existing administrator");
        },
        promoteVerifiedUser: async () => false,
        revokeTemporarySession: async () => {},
    });

    assert.equal(
        await existingAdminProvision("admin@example.invalid", "unused"),
        "already-provisioned",
    );
});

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

test("startup initialization failure logs only a sanitized classification and rejects", async () => {
    let listenCalled = false;
    let logged: unknown;
    const logger = {
        error(details: unknown) {
            logged = details;
        },
    };

    await assert.rejects(
        () => initializeServer(
            async () => {
                const error = new Error("synthetic secret-bearing database URL");
                error.name = "SyntheticDatabaseError";
                throw error;
            },
            () => {
                listenCalled = true;
            },
            logger,
        ),
        /Server initialization failed/,
    );
    assert.equal(listenCalled, false);
    assert.deepEqual(logged, {
        errorName: "SyntheticDatabaseError",
        errorCode: undefined,
    });
});
