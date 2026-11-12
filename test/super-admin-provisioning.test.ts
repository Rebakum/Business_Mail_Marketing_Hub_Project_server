import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountType, PlatformRole, UserStatus } from "../prisma/generated/prisma/enums";
import {
    createSuperAdminSeed,
    readSuperAdminConfig,
    seedSuperAdmin,
} from "../src/app/scripts/seedSuperAdmin";

const config = {
    name: "Test Administrator",
    email: "admin@example.invalid",
    password: "Password!@#",
};

const existingAdmin = {
    id: "super-admin-id",
    email: config.email,
    accountType: AccountType.STAFF,
    platformRole: PlatformRole.SUPER_ADMIN,
    status: UserStatus.ACTIVE,
    isDeleted: false,
    emailVerified: true,
};

type TestAccount = {
    id: string;
    email: string;
    accountType: AccountType;
    platformRole: PlatformRole | null;
    status: UserStatus;
    isDeleted: boolean;
    emailVerified: boolean;
};

function createDependencies(initialAccount: TestAccount | null) {
    let account = initialAccount;
    let createCalls = 0;
    let credentialChecks = 0;
    let roleAssignments = 0;
    let cleanupCalls = 0;
    let sessionCleanupCalls = 0;
    let credentialVerificationFails = false;

    const seed = createSuperAdminSeed({
        findUser: async (email) => account?.email === email ? account : null,
        findExistingSuperAdmin: async () => account?.platformRole === PlatformRole.SUPER_ADMIN
            ? { email: account.email }
            : null,
        verifyCredentials: async () => {
            credentialChecks += 1;
            if (credentialVerificationFails) {
                throw new Error("Invalid password");
            }
            if (!account) {
                throw new Error("Expected an existing account");
            }
            return { userId: account.id, sessionToken: "verify-session" };
        },
        createUser: async (details) => {
            assert.deepEqual(details, config);
            createCalls += 1;
            account = {
                ...existingAdmin,
                id: "new-admin-id",
                accountType: AccountType.CUSTOMER,
                platformRole: null,
                emailVerified: false,
            };
            return { id: "new-admin-id", sessionToken: "new-session" };
        },
        assignRole: async (id, email) => {
            assert.equal(id, "new-admin-id");
            assert.equal(email, config.email);
            roleAssignments += 1;
            account = { ...existingAdmin, id };
            return true;
        },
        removeCreatedUser: async () => {
            cleanupCalls += 1;
            account = null;
        },
        removeSession: async (token) => {
            assert.ok(token === "new-session" || token === "verify-session");
            sessionCleanupCalls += 1;
        },
    });

    return {
        seed,
        failCredentialVerification: () => { credentialVerificationFails = true; },
        counts: () => ({ createCalls, credentialChecks, roleAssignments, cleanupCalls, sessionCleanupCalls }),
    };
}

test("existing configured admin prints the expected result without account or session changes", async () => {
    const dependencies = createDependencies(existingAdmin);
    const result = await dependencies.seed(config);
    const output = result === "already-exists" ? "Already admin exists" : "Admin created successfully";
    assert.equal(result, "already-exists");
    assert.equal(output, "Already admin exists");
    assert.deepEqual(dependencies.counts(), {
        createCalls: 0,
        credentialChecks: 1,
        roleAssignments: 0,
        cleanupCalls: 0,
        sessionCleanupCalls: 1,
    });
});

test("missing admin is created and assigned once via the existing Better Auth flow", async () => {
    const dependencies = createDependencies(null);
    const result = await dependencies.seed(config);
    const output = result === "already-exists" ? "Already admin exists" : "Admin created successfully";
    assert.equal(result, "created");
    assert.equal(output, "Admin created successfully");
    assert.deepEqual(dependencies.counts(), {
        createCalls: 1,
        credentialChecks: 0,
        roleAssignments: 1,
        cleanupCalls: 0,
        sessionCleanupCalls: 1,
    });

    assert.equal(await dependencies.seed(config), "already-exists");
    assert.equal(dependencies.counts().createCalls, 1);
    assert.equal(dependencies.counts().credentialChecks, 1);
    assert.equal(dependencies.counts().sessionCleanupCalls, 2);
});

test("existing admin with mismatched configured credentials fails without account changes", async () => {
    const dependencies = createDependencies(existingAdmin);
    dependencies.failCredentialVerification();

    await assert.rejects(
        () => dependencies.seed(config),
        /Configured Super Admin credentials could not be verified; no changes were made/,
    );
    assert.deepEqual(dependencies.counts(), {
        createCalls: 0,
        credentialChecks: 1,
        roleAssignments: 0,
        cleanupCalls: 0,
        sessionCleanupCalls: 0,
    });
});

test("conflicting configured accounts and a different existing admin fail without mutation", async () => {
    for (const account of [
        { ...existingAdmin, accountType: AccountType.CUSTOMER, platformRole: null },
        { ...existingAdmin, platformRole: PlatformRole.EMPLOYEE },
        { ...existingAdmin, status: UserStatus.SUSPENDED },
        { ...existingAdmin, isDeleted: true },
        { ...existingAdmin, emailVerified: false },
    ]) {
        const dependencies = createDependencies(account);
        await assert.rejects(() => dependencies.seed(config), /conflicting role or status; no changes were made/);
        assert.deepEqual(dependencies.counts(), {
            createCalls: 0,
            credentialChecks: 0,
            roleAssignments: 0,
            cleanupCalls: 0,
            sessionCleanupCalls: 0,
        });
    }

    const otherAdmin = createDependencies({ ...existingAdmin, email: "other@example.invalid" });
    await assert.rejects(() => otherAdmin.seed(config), /A different Super Admin account already exists/);
    assert.equal(otherAdmin.counts().createCalls, 0);
});

test("configuration only requires the existing env vars and leaves password rules to Better Auth", () => {
    assert.deepEqual(readSuperAdminConfig({
        SUPER_ADMIN_NAME: " Test Admin ",
        SUPER_ADMIN_EMAIL: "ADMIN@example.invalid",
        SUPER_ADMIN_PASSWORD: "Password!@#",
    }), {
        name: "Test Admin",
        email: "admin@example.invalid",
        password: "Password!@#",
    });

    assert.throws(() => readSuperAdminConfig({}), /SUPER_ADMIN_NAME, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD/);
});

test("explicit admin seeding is disabled in production", async () => {
    assert.equal(process.env.NODE_ENV, "production");
    await assert.rejects(
        () => seedSuperAdmin(),
        /Super Admin seeding is disabled in production/,
    );
});
