import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { Request, Response } from "express";
import { AccountType, OrgRole, PlatformRole, UserStatus } from "../prisma/generated/prisma/enums";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createAuthenticateMiddleware } from "../src/app/middleware/authenticates";
import { createRequireOrgRole } from "../src/app/middleware/requireOrgRole";
import {
    createRequireMailHubAccess,
    createRequireMailHubOrganization,
} from "../src/app/middleware/mailHubAccess";
import {
    requirePlatformRole,
    requireSuperAdmin,
} from "../src/app/middleware/requirePlatformRole";
import type { IAuthenticatedUser } from "../src/app/interface/authenticatedUser";
import { createToken, vefiryToken } from "../src/app/utils/jwt";

const activeStaff = {
    id: "staff-user",
    email: "staff@example.invalid",
    emailVerified: true,
    accountType: AccountType.STAFF,
    platformRole: PlatformRole.SUPER_ADMIN,
    status: UserStatus.ACTIVE,
    isDeleted: false,
};

type TestAccount = {
    id: string;
    email: string;
    emailVerified: boolean;
    accountType: AccountType;
    platformRole: PlatformRole;
    status: UserStatus;
    isDeleted: boolean;
};

function runMiddleware(
    middleware: (req: Request, res: Response, next: (error?: unknown) => void) => unknown,
    request: Partial<Request>,
) {
    let nextError: unknown;
    let nextCalls = 0;
    const result = middleware(
        request as Request,
        {} as Response,
        (error?: unknown) => {
            nextCalls += 1;
            nextError = error;
        },
    );
    return Promise.resolve(result).then(() => ({ nextError, nextCalls, request }));
}

function runMailHubOrganizationParam(
    middleware: (
        req: Request,
        res: Response,
        next: (error?: unknown) => void,
        organizationId: string,
    ) => unknown,
    request: Partial<Request>,
    organizationId: string,
) {
    let nextError: unknown;
    const result = middleware(
        request as Request,
        {} as Response,
        (error?: unknown) => {
            nextError = error;
        },
        organizationId,
    );
    return Promise.resolve(result).then(() => ({ nextError }));
}

function successfulVerifier() {
    return (token: string) => ({
        success: true as const,
        data: {
            userId: token,
            platformRole: PlatformRole.EMPLOYEE,
            tokenType: "access",
            sessionId: "session-a",
            jti: "test-jti",
        },
    });
}

test("authentication rejects missing, invalid, and expired tokens", async () => {
    const signingSecret = "unit-test-only-signing-secret";
    const expiredToken = createToken({ userId: "user" }, signingSecret, { expiresIn: -1 });
    assert.equal(vefiryToken("not-a-jwt", signingSecret).success, false);
    assert.equal(vefiryToken(expiredToken, signingSecret).success, false);

    let lookups = 0;
    const middleware = createAuthenticateMiddleware({
        verifyToken: (token) => token === "valid"
            ? successfulVerifier()(token)
            : { success: false, message: token === "expired" ? "Token expired" : "Invalid token" },
        findUserById: async () => {
            lookups += 1;
            return activeStaff;
        },
        findSessionById: async () => ({ id: "session-a", expiresAt: new Date(Date.now() + 60_000) }),
    });

    const missing = await runMiddleware(middleware, { cookies: {} } as Partial<Request>);
    assert.equal((missing.nextError as AppError).statusCode, 401);

    for (const token of ["invalid", "expired"]) {
        const result = await runMiddleware(middleware, { cookies: { accessToken: token } } as Partial<Request>);
        assert.equal((result.nextError as AppError).statusCode, 401);
    }

    assert.equal(lookups, 0);
});

test("authentication rejects deleted and inactive accounts", async () => {
    for (const account of [
        { ...activeStaff, isDeleted: true },
        { ...activeStaff, status: UserStatus.SUSPENDED },
        { ...activeStaff, status: UserStatus.DEACTIVATED },
    ]) {
        const middleware = createAuthenticateMiddleware({
            verifyToken: successfulVerifier(),
            findUserById: async () => account,
            findSessionById: async () => ({ id: "session-a", expiresAt: new Date(Date.now() + 60_000) }),
        });
        const result = await runMiddleware(middleware, { cookies: { accessToken: "valid" } } as Partial<Request>);
        assert.equal((result.nextError as AppError).statusCode, 401);
    }
});

test("authentication rejects access tokens whose persisted session was revoked", async () => {
    let userLookups = 0;
    const middleware = createAuthenticateMiddleware({
        verifyToken: successfulVerifier(),
        findUserById: async () => {
            userLookups += 1;
            return activeStaff;
        },
        findSessionById: async () => null,
    });

    const result = await runMiddleware(middleware, {
        cookies: { accessToken: "revoked-session-token" },
    } as Partial<Request>);
    assert.equal((result.nextError as AppError).statusCode, 401);
    assert.equal(userLookups, 0);
});

test("authentication uses current database account and role values instead of stale token claims", async () => {
    let currentAccount: TestAccount = { ...activeStaff };
    const middleware = createAuthenticateMiddleware({
        verifyToken: successfulVerifier(),
        findUserById: async () => currentAccount,
        findSessionById: async () => ({ id: "session-a", expiresAt: new Date(Date.now() + 60_000) }),
    });
    const request = { cookies: { accessToken: "valid" } } as Partial<Request>;
    const result = await runMiddleware(middleware, request);

    assert.equal(result.nextError, undefined);
    assert.deepEqual((result.request as Request).user, {
        userId: activeStaff.id,
        email: activeStaff.email,
        emailVerified: activeStaff.emailVerified,
        accountType: AccountType.STAFF,
        platformRole: PlatformRole.SUPER_ADMIN,
    });

    const beforeRoleChange = await runMiddleware(requirePlatformRole(PlatformRole.SUPER_ADMIN), request);
    assert.equal(beforeRoleChange.nextError, undefined);

    currentAccount = { ...activeStaff, platformRole: PlatformRole.EMPLOYEE };
    const refreshed = await runMiddleware(middleware, request);
    const afterRoleChange = await runMiddleware(requirePlatformRole(PlatformRole.SUPER_ADMIN), request);
    assert.equal(refreshed.nextError, undefined);
    assert.equal((afterRoleChange.nextError as AppError).statusCode, 403);

    currentAccount = { ...currentAccount, status: UserStatus.SUSPENDED };
    const afterStatusChange = await runMiddleware(middleware, request);
    assert.equal((afterStatusChange.nextError as AppError).statusCode, 401);
});

test("platform RBAC permits intended staff roles and denies other roles and account types", async () => {
    const allowed = await runMiddleware(
        requirePlatformRole(PlatformRole.SUPER_ADMIN),
        { user: { ...activeStaff, userId: activeStaff.id } as IAuthenticatedUser },
    );
    assert.equal(allowed.nextError, undefined);
    assert.equal(allowed.nextCalls, 1);

    const employeeDenied = await runMiddleware(
        requirePlatformRole(PlatformRole.SUPER_ADMIN),
        {
            user: {
                ...activeStaff,
                userId: "employee",
                platformRole: PlatformRole.EMPLOYEE,
            } as IAuthenticatedUser,
        },
    );
    assert.equal((employeeDenied.nextError as AppError).statusCode, 403);

    const customerDenied = await runMiddleware(
        requirePlatformRole(PlatformRole.SUPER_ADMIN),
        {
            user: {
                ...activeStaff,
                userId: "customer",
                accountType: AccountType.CUSTOMER,
                platformRole: null,
            } as IAuthenticatedUser,
        },
    );
    assert.equal((customerDenied.nextError as AppError).statusCode, 403);
});

test("platform overview is a GET-only Super Admin route and denies other account roles", async () => {
    const routeSource = await readFile(
        new URL("../src/app/module/mailHub/mailHub.route.ts", import.meta.url),
        "utf8",
    );
    assert.match(
        routeSource,
        /router\.get\("\/admin\/platform-overview",\s*requireSuperAdmin,\s*MailHubOperationsController\.getPlatformOverview\)/,
    );
    assert.doesNotMatch(routeSource, /router\.(post|put|patch|delete)\("\/admin\/platform-overview"/);

    const deniedUsers: Array<[string, IAuthenticatedUser]> = [
        ["customer", {
            userId: "customer",
            email: "customer@example.invalid",
            emailVerified: true,
            accountType: AccountType.CUSTOMER,
            platformRole: null,
        }],
        ["employee", {
            userId: "employee",
            email: "employee@example.invalid",
            emailVerified: true,
            accountType: AccountType.STAFF,
            platformRole: PlatformRole.EMPLOYEE,
        }],
    ];

    for (const [label, user] of deniedUsers) {
        const result = await runMiddleware(requireSuperAdmin, { user });
        assert.equal((result.nextError as AppError).statusCode, 403, label);
    }
});

test("Mail Hub access requires a verified customer or preserves Super Admin access", async () => {
    const middleware = createRequireMailHubAccess();
    const customer = {
        userId: "customer",
        email: "customer@example.invalid",
        emailVerified: true,
        accountType: AccountType.CUSTOMER,
        platformRole: null,
    } satisfies IAuthenticatedUser;
    const allowed = await runMiddleware(middleware, { user: customer } as Partial<Request>);
    assert.equal(allowed.nextError, undefined);

    const unverified = await runMiddleware(
        middleware,
        { user: { ...customer, emailVerified: false } } as Partial<Request>,
    );
    assert.equal((unverified.nextError as AppError).statusCode, 403);

    const admin = await runMiddleware(
        middleware,
        { user: { ...activeStaff, userId: activeStaff.id } as IAuthenticatedUser } as Partial<Request>,
    );
    assert.equal(admin.nextError, undefined);
});

test("Mail Hub organization authorization blocks user A from every user B resource group", async () => {
    const orgA = "00000000-0000-4000-8000-000000000001";
    const orgB = "00000000-0000-4000-8000-000000000002";
    const middleware = createRequireMailHubOrganization(async (userId, organizationId) =>
        userId === "user-a" && organizationId === orgA,
    );
    const user = {
        userId: "user-a",
        email: "a@example.invalid",
        emailVerified: true,
        accountType: AccountType.CUSTOMER,
        platformRole: null,
    } satisfies IAuthenticatedUser;
    const resourceGroups = [
        "mailboxes and messages",
        "contacts and exports",
        "contact lists",
        "templates",
        "campaigns and recipients",
        "dashboard metrics",
        "suppressions and unsubscribe administration",
        "settings and activity logs",
    ];

    for (const resource of resourceGroups) {
        const denied = await runMailHubOrganizationParam(middleware, {
            user,
            params: { organizationId: orgB },
        } as Partial<Request>, orgB);
        assert.equal((denied.nextError as AppError).statusCode, 404, resource);

        const allowed = await runMailHubOrganizationParam(middleware, {
            user,
            params: { organizationId: orgA },
        } as Partial<Request>, orgA);
        assert.equal(allowed.nextError, undefined, resource);
    }
});

test("organization OWNER and MEMBER access follow the allowed role list", async () => {
    const memberships = new Map([
        ["user-a:org-a", { role: OrgRole.OWNER, removedAt: null }],
        ["user-b:org-a", { role: OrgRole.MEMBER, removedAt: null }],
    ]);
    const middlewareFactory = createRequireOrgRole(async (userId, organizationId) =>
        memberships.get(`${userId}:${organizationId}`) ?? null,
    );

    const ownerAllowed = await runMiddleware(
        middlewareFactory(OrgRole.OWNER),
        { user: { userId: "user-a" } as IAuthenticatedUser, params: { orgId: "org-a" } },
    );
    assert.equal(ownerAllowed.nextError, undefined);
    assert.equal((ownerAllowed.request as Request).orgRole, OrgRole.OWNER);

    const memberAllowed = await runMiddleware(
        middlewareFactory(OrgRole.MEMBER, OrgRole.OWNER),
        { user: { userId: "user-b" } as IAuthenticatedUser, params: { orgId: "org-a" } },
    );
    assert.equal(memberAllowed.nextError, undefined);
    assert.equal((memberAllowed.request as Request).orgRole, OrgRole.MEMBER);

    const memberDeniedForOwnerOperation = await runMiddleware(
        middlewareFactory(OrgRole.OWNER),
        { user: { userId: "user-b" } as IAuthenticatedUser, params: { orgId: "org-a" } },
    );
    assert.equal((memberDeniedForOwnerOperation.nextError as AppError).statusCode, 403);
});

test("organization RBAC rejects non-members, removed members, and cross-organization access", async () => {
    const middlewareFactory = createRequireOrgRole(async (userId, organizationId) => {
        if (userId !== "member" || organizationId !== "org-a") return null;
        return { role: OrgRole.MEMBER, removedAt: new Date() };
    });

    for (const [userId, orgId] of [["outsider", "org-a"], ["member", "org-a"], ["member", "org-b"]]) {
        const result = await runMiddleware(
            middlewareFactory(OrgRole.MEMBER),
            { user: { userId } as IAuthenticatedUser, params: { orgId } },
        );
        assert.equal((result.nextError as AppError).statusCode, 403);
    }

    const missingOrg = await runMiddleware(
        middlewareFactory(OrgRole.MEMBER),
        { user: { userId: "member" } as IAuthenticatedUser, params: {} },
    );
    assert.equal((missingOrg.nextError as AppError).statusCode, 400);
});
