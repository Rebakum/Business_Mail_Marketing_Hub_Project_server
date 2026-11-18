import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountType } from "../prisma/generated/prisma/enums";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createExpiredUnverifiedSignupCleanup } from "../src/app/module/auth/expiredUnverifiedCleanup";
import { createRegistrationFlow, type RegistrationUser } from "../src/app/module/auth/registrationFlow";
import {
    createCooldownProtectedVerificationSender,
    VERIFICATION_EMAIL_COOLDOWN_MS,
} from "../src/app/module/auth/verificationEmailCooldown";
import { assertUserEmailVerified } from "../src/app/module/auth/loginVerificationPolicy";

const signup = {
    name: "Test Customer",
    email: "customer@example.invalid",
    password: "test-password-only",
};

function createRegistrationFixture() {
    const users = new Map<string, RegistrationUser>();
    const accounts = new Set<string>();
    const sessions = new Set<string>();
    const organizations = new Set<string>();
    const memberships = new Set<string>();
    const verifications = new Set<string>();
    let createUserCalls = 0;
    let sendCalls = 0;
    let failDelivery = false;
    let mailConfigured = true;

    const flow = createRegistrationFlow({
        assertMailTransportConfigured() {
            if (!mailConfigured) {
                throw new AppError(503, "We could not send the verification email. Please try again later.");
            }
        },
        async cleanupExpiredUnverifiedUsers() {},
        async findUserByEmail(email) {
            return [...users.values()].find((user) => user.email === email) ?? null;
        },
        async createUser(payload) {
            createUserCalls += 1;
            const user: RegistrationUser = {
                id: `user-${createUserCalls}`,
                name: payload.name,
                email: payload.email,
                emailVerified: false,
                accountType: AccountType.CUSTOMER,
                platformRole: null,
            };
            users.set(user.id, user);
            accounts.add(user.id);
            sessions.add(user.id);
            return user;
        },
        async ensureWorkspace(userId) {
            organizations.add(userId);
            memberships.add(userId);
            return { id: `organization-${userId}`, name: "Test Workspace" };
        },
        async sendVerificationEmail(email) {
            sendCalls += 1;
            verifications.add(email);
            if (failDelivery) throw new Error("mock transport failure");
        },
        async rollbackSignup(userId, email) {
            users.delete(userId);
            accounts.delete(userId);
            sessions.delete(userId);
            organizations.delete(userId);
            memberships.delete(userId);
            verifications.delete(email);
        },
        logRollbackFailure() {},
    });

    return {
        flow,
        users,
        accounts,
        sessions,
        organizations,
        memberships,
        verifications,
        setFailDelivery(value: boolean) { failDelivery = value; },
        setMailConfigured(value: boolean) { mailConfigured = value; },
        get createUserCalls() { return createUserCalls; },
        get sendCalls() { return sendCalls; },
    };
}

test("unconfigured mail transport fails before creating signup rows", async () => {
    const fixture = createRegistrationFixture();
    fixture.setMailConfigured(false);

    await assert.rejects(
        fixture.flow.register(signup, new Headers()),
        (error: unknown) =>
            error instanceof AppError &&
            error.statusCode === 503 &&
            error.message === "We could not send the verification email. Please try again later.",
    );
    assert.equal(fixture.createUserCalls, 0);
    assert.equal(fixture.sendCalls, 0);
    assert.equal(fixture.users.size, 0);
});

test("successful registration creates one workspace and sends one mocked verification message", async () => {
    const fixture = createRegistrationFixture();

    const result = await fixture.flow.register(signup, new Headers());

    assert.equal(result.created, true);
    assert.equal(result.verificationSent, true);
    assert.equal(result.organization?.id, "organization-user-1");
    assert.equal(fixture.createUserCalls, 1);
    assert.equal(fixture.sendCalls, 1);
    assert.equal(fixture.users.size, 1);
    assert.equal(fixture.organizations.size, 1);
    assert.equal(fixture.memberships.size, 1);
});

test("verification mail failure rolls back every new signup row", async () => {
    const fixture = createRegistrationFixture();
    fixture.setFailDelivery(true);

    await assert.rejects(
        fixture.flow.register(signup, new Headers()),
        (error: unknown) =>
            error instanceof AppError &&
            error.statusCode === 503 &&
            error.message === "We could not send the verification email. Please try again later.",
    );

    assert.deepEqual({
        users: fixture.users.size,
        accounts: fixture.accounts.size,
        sessions: fixture.sessions.size,
        organizations: fixture.organizations.size,
        memberships: fixture.memberships.size,
        verifications: fixture.verifications.size,
    }, {
        users: 0,
        accounts: 0,
        sessions: 0,
        organizations: 0,
        memberships: 0,
        verifications: 0,
    });
});

test("verified duplicate registration returns 409 without creating or sending", async () => {
    const fixture = createRegistrationFixture();
    fixture.users.set("verified-user", {
        id: "verified-user",
        name: "Verified Customer",
        email: signup.email,
        emailVerified: true,
        accountType: AccountType.CUSTOMER,
        platformRole: null,
    });

    await assert.rejects(
        fixture.flow.register(signup, new Headers()),
        (error: unknown) =>
            error instanceof AppError &&
            error.statusCode === 409 &&
            error.message === "An account with this email already exists. Please log in.",
    );
    assert.equal(fixture.createUserCalls, 0);
    assert.equal(fixture.sendCalls, 0);
    assert.equal(fixture.users.size, 1);
});

test("unverified duplicate resends without creating a second user", async () => {
    const fixture = createRegistrationFixture();
    const existing: RegistrationUser = {
        id: "existing-user",
        name: "Existing Customer",
        email: signup.email,
        emailVerified: false,
        accountType: AccountType.CUSTOMER,
        platformRole: null,
    };
    fixture.users.set(existing.id, existing);

    const result = await fixture.flow.register(signup, new Headers());

    assert.equal(result.created, false);
    assert.equal(result.user.id, existing.id);
    assert.equal(fixture.createUserCalls, 0);
    assert.equal(fixture.sendCalls, 1);
    assert.equal(fixture.users.size, 1);
});

test("failed resend reports a delivery error without deleting the existing account", async () => {
    const fixture = createRegistrationFixture();
    const existing: RegistrationUser = {
        id: "existing-user",
        name: "Existing Customer",
        email: signup.email,
        emailVerified: false,
        accountType: AccountType.CUSTOMER,
        platformRole: null,
    };
    fixture.users.set(existing.id, existing);
    fixture.setFailDelivery(true);

    await assert.rejects(
        fixture.flow.resend(signup.email, new Headers()),
        (error: unknown) =>
            error instanceof AppError &&
            error.statusCode === 503 &&
            error.message === "We could not send the verification email. Please try again later.",
    );
    assert.equal(fixture.users.has(existing.id), true);
    assert.equal(fixture.createUserCalls, 0);
});

test("verification resend cooldown blocks a second send until 60 seconds pass", async () => {
    const reservedAt = new Map<string, number>();
    let now = 1_000;
    let sends = 0;
    const sender = createCooldownProtectedVerificationSender({
        now: () => now,
        async reserve(email, requestedAt, expiresAt) {
            const previousExpiry = reservedAt.get(email);
            if (previousExpiry && previousExpiry > requestedAt.getTime()) return false;
            reservedAt.set(email, expiresAt.getTime());
            return true;
        },
        async send() {
            sends += 1;
        },
    });

    await sender(signup.email, new Headers());
    await assert.rejects(
        sender(signup.email, new Headers()),
        (error: unknown) => error instanceof AppError && error.statusCode === 429,
    );
    now += VERIFICATION_EMAIL_COOLDOWN_MS;
    await sender(signup.email, new Headers());
    assert.equal(sends, 2);
});

test("expired unverified cleanup removes only old customer signups without sessions or Mail Hub data", async () => {
    const now = Date.parse("2026-11-18T00:00:00.000Z");
    const old = new Date(now - 49 * 60 * 60 * 1000);
    const recent = new Date(now - 24 * 60 * 60 * 1000);
    const users = new Map([
        ["expired-customer", {
            id: "expired-customer",
            email: "expired@example.invalid",
            createdAt: old,
            emailVerified: false,
            accountType: AccountType.CUSTOMER,
            platformRole: null as string | null,
        }],
        ["verified-customer", {
            id: "verified-customer",
            email: "verified@example.invalid",
            createdAt: old,
            emailVerified: true,
            accountType: AccountType.CUSTOMER,
            platformRole: null as string | null,
        }],
        ["admin-customer-address", {
            id: "admin-customer-address",
            email: "admin@example.com",
            createdAt: old,
            emailVerified: false,
            accountType: AccountType.CUSTOMER,
            platformRole: null as string | null,
        }],
        ["staff-user", {
            id: "staff-user",
            email: "staff@example.invalid",
            createdAt: old,
            emailVerified: false,
            accountType: AccountType.STAFF,
            platformRole: "EMPLOYEE",
        }],
        ["recent-customer", {
            id: "recent-customer",
            email: "recent@example.invalid",
            createdAt: recent,
            emailVerified: false,
            accountType: AccountType.CUSTOMER,
            platformRole: null as string | null,
        }],
        ["customer-with-session", {
            id: "customer-with-session",
            email: "session@example.invalid",
            createdAt: old,
            emailVerified: false,
            accountType: AccountType.CUSTOMER,
            platformRole: null as string | null,
        }],
        ["customer-with-mail-data", {
            id: "customer-with-mail-data",
            email: "maildata@example.invalid",
            createdAt: old,
            emailVerified: false,
            accountType: AccountType.CUSTOMER,
            platformRole: null as string | null,
        }],
    ]);
    const deleted: string[] = [];
    const cleanup = createExpiredUnverifiedSignupCleanup({
        async findExpiredCandidates(cutoff) {
            return [...users.values()]
                .filter((user) => user.createdAt < cutoff)
                .map(({ id, email }) => ({ id, email }));
        },
        async transaction(operation) {
            return operation({
                async lockUser() {},
                async findEligibleUser(userId, cutoff) {
                    const user = users.get(userId);
                    return user &&
                        user.createdAt < cutoff &&
                        !user.emailVerified &&
                        user.accountType === AccountType.CUSTOMER &&
                        user.platformRole === null &&
                        user.email.toLowerCase() !== "admin@example.com"
                        ? { id: user.id, email: user.email }
                        : null;
                },
                async hasSessions(userId) {
                    return userId === "customer-with-session";
                },
                async hasMailHubData(userId) {
                    return userId === "customer-with-mail-data";
                },
                async deleteSignupData(user) {
                    deleted.push(user.id);
                    users.delete(user.id);
                },
            });
        },
    }, () => now);

    await cleanup();

    assert.deepEqual(deleted, ["expired-customer"]);
    assert.equal(users.has("verified-customer"), true);
    assert.equal(users.has("admin-customer-address"), true);
    assert.equal(users.has("staff-user"), true);
    assert.equal(users.has("recent-customer"), true);
    assert.equal(users.has("customer-with-session"), true);
    assert.equal(users.has("customer-with-mail-data"), true);
});

test("unverified user is denied before authentication can create a session", () => {
    assert.throws(
        () => assertUserEmailVerified(false),
        (error: unknown) => error instanceof AppError && error.statusCode === 403,
    );
    assert.doesNotThrow(() => assertUserEmailVerified(true));
});
