import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createCleanupOrphanedSignup,
    createEnsurePersonalWorkspace,
    provisionWorkspaceOrRollback,
    type PersonalWorkspace,
    type PersonalWorkspaceDatabase,
    type SignupCleanupDatabase,
} from "../src/app/module/auth/personalWorkspace";

function createWorkspaceStore() {
    const organizations = new Map<string, PersonalWorkspace>();
    const memberships = new Map<string, PersonalWorkspace>();
    const store: PersonalWorkspaceDatabase = {
        async transaction(operation) {
            return operation({
                async lockUser() {},
                async findActiveOwnerMembership(userId) {
                    const organization = memberships.get(userId);
                    return organization ? { organization } : null;
                },
                async createOrganization(input) {
                    assert.equal([...organizations.values()].some(({ slug }) => slug === input.slug), false);
                    const organization = {
                        id: `organization-${organizations.size + 1}`,
                        ...input,
                    };
                    organizations.set(organization.id, organization);
                    return organization;
                },
                async createOwnerMembership(userId, organizationId) {
                    const organization = organizations.get(organizationId);
                    assert.ok(organization);
                    memberships.set(userId, organization);
                },
            });
        },
    };
    return { store, organizations, memberships };
}

test("registrations with similar names and emails receive distinct personal workspace slugs", async () => {
    const { store, organizations, memberships } = createWorkspaceStore();
    const ensureWorkspace = createEnsurePersonalWorkspace(store);
    const registrations = [
        { userId: "user-1", name: "Jamie Rivera", email: "jamie@example.invalid" },
        { userId: "user-2", name: "Jamie Rivera", email: "jamie+second@example.invalid" },
    ];

    const workspaces = await Promise.all(registrations.map(async ({ userId, name }) => ({
        userId,
        organization: await ensureWorkspace(userId, name),
    })));

    assert.equal(workspaces.length, 2);
    assert.notEqual(workspaces[0].organization.id, workspaces[1].organization.id);
    assert.notEqual(workspaces[0].organization.slug, workspaces[1].organization.slug);
    assert.match(workspaces[0].organization.slug!, /^jamie-rivera-[0-9a-f-]{36}$/);
    assert.match(workspaces[1].organization.slug!, /^jamie-rivera-[0-9a-f-]{36}$/);
    assert.equal(organizations.size, 2);
    assert.equal(memberships.get("user-1")?.id, workspaces[0].organization.id);
    assert.equal(memberships.get("user-2")?.id, workspaces[1].organization.id);
});

test("legacy users with an active workspace keep that organization", async () => {
    const { store, organizations, memberships } = createWorkspaceStore();
    const ensureWorkspace = createEnsurePersonalWorkspace(store);
    const existing = {
        id: "existing-organization",
        name: "Existing Workspace",
        slug: "existing-workspace",
    };
    organizations.set(existing.id, existing);
    memberships.set("legacy-user", existing);

    assert.deepEqual(await ensureWorkspace("legacy-user", "Legacy User"), existing);
    assert.equal(organizations.size, 1);
});

test("repeated personal-workspace provisioning creates only one owner workspace", async () => {
    const { store, organizations, memberships } = createWorkspaceStore();
    const ensureWorkspace = createEnsurePersonalWorkspace(store);

    const first = await ensureWorkspace("super-admin", "Platform Admin");
    const second = await ensureWorkspace("super-admin", "Platform Admin");

    assert.equal(first.id, second.id);
    assert.equal(organizations.size, 1);
    assert.equal(memberships.get("super-admin")?.id, first.id);
});

test("forced workspace provisioning failure rolls back every signup record", async () => {
    const userId = "failed-signup-user";
    const email = "failed-signup@example.invalid";
    const organizationId = "failed-signup-organization";
    const records = {
        users: new Set([userId]),
        sessions: new Set([userId]),
        accounts: new Set([userId]),
        memberships: new Map([[userId, organizationId]]),
        organizations: new Set([organizationId]),
        verifications: new Set([email]),
    };
    const deletionOrder: string[] = [];
    const database: SignupCleanupDatabase = {
        async transaction(operation) {
            return operation({
                async listMembershipOrganizationIds(id) {
                    return records.memberships.has(id) ? [records.memberships.get(id)!] : [];
                },
                async deleteVerificationRecords(identifier) {
                    deletionOrder.push("verification");
                    records.verifications.delete(identifier);
                },
                async deleteSessions(id) {
                    deletionOrder.push("sessions");
                    records.sessions.delete(id);
                },
                async deleteAccounts(id) {
                    deletionOrder.push("accounts");
                    records.accounts.delete(id);
                },
                async deleteMemberships(id) {
                    deletionOrder.push("membership");
                    records.memberships.delete(id);
                },
                async deleteOrganizations(ids) {
                    deletionOrder.push("organization");
                    ids.forEach((id) => records.organizations.delete(id));
                },
                async deleteUser(id) {
                    deletionOrder.push("user");
                    records.users.delete(id);
                },
            });
        },
    };
    const rollback = createCleanupOrphanedSignup(database);

    await assert.rejects(
        provisionWorkspaceOrRollback(
            async () => { throw new Error("forced provisioning failure"); },
            () => rollback(userId, email),
        ),
        /forced provisioning failure/,
    );

    assert.deepEqual(deletionOrder, [
        "verification",
        "sessions",
        "accounts",
        "membership",
        "organization",
        "user",
    ]);
    assert.deepEqual({
        users: records.users.size,
        sessions: records.sessions.size,
        accounts: records.accounts.size,
        memberships: records.memberships.size,
        organizations: records.organizations.size,
        verifications: records.verifications.size,
    }, {
        users: 0,
        sessions: 0,
        accounts: 0,
        memberships: 0,
        organizations: 0,
        verifications: 0,
    });
});
