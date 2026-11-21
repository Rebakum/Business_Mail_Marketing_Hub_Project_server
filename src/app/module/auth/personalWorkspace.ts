import { randomUUID } from "node:crypto";

export interface PersonalWorkspace {
    id: string;
    name: string;
    slug: string | null;
}

export interface PersonalWorkspaceTransaction {
    lockUser(userId: string): Promise<void>;
    findActiveOwnerMembership(userId: string): Promise<{ organization: PersonalWorkspace } | null>;
    createOrganization(input: { name: string; slug: string }): Promise<PersonalWorkspace>;
    createOwnerMembership(userId: string, organizationId: string): Promise<void>;
}

export interface PersonalWorkspaceDatabase {
    transaction<T>(operation: (transaction: PersonalWorkspaceTransaction) => Promise<T>): Promise<T>;
}

export interface SignupCleanupTransaction {
    listMembershipOrganizationIds(userId: string): Promise<string[]>;
    deleteVerificationRecords(email: string): Promise<void>;
    deleteSessions(userId: string): Promise<void>;
    deleteAccounts(userId: string): Promise<void>;
    deleteMemberships(userId: string): Promise<void>;
    deleteOrganizations(organizationIds: string[]): Promise<void>;
    deleteUser(userId: string): Promise<void>;
}

export interface SignupCleanupDatabase {
    transaction<T>(operation: (transaction: SignupCleanupTransaction) => Promise<T>): Promise<T>;
}

export class WorkspaceRollbackFailure extends Error {
    constructor(
        readonly provisioningError: unknown,
        readonly rollbackError: unknown,
    ) {
        super("Personal workspace provisioning and rollback both failed.");
        this.name = "WorkspaceRollbackFailure";
    }
}

export function createCleanupOrphanedSignup(database: SignupCleanupDatabase) {
    return (userId: string, email: string) => database.transaction(async (transaction) => {
        const organizationIds = await transaction.listMembershipOrganizationIds(userId);
        await transaction.deleteVerificationRecords(email);
        await transaction.deleteSessions(userId);
        await transaction.deleteAccounts(userId);
        await transaction.deleteMemberships(userId);
        await transaction.deleteOrganizations(organizationIds);
        await transaction.deleteUser(userId);
    });
}

export async function provisionWorkspaceOrRollback<T>(
    provision: () => Promise<T>,
    rollback: () => Promise<void>,
): Promise<T> {
    try {
        return await provision();
    } catch (provisioningError) {
        try {
            await rollback();
        } catch (rollbackError) {
            throw new WorkspaceRollbackFailure(provisioningError, rollbackError);
        }
        throw provisioningError;
    }
}

export function createPersonalWorkspaceSlug(name: string): string {
    const base = name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 48)
        .replace(/-$/g, "") || "workspace";
    return `${base}-${randomUUID()}`;
}

export function createEnsurePersonalWorkspace(database: PersonalWorkspaceDatabase) {
    return (userId: string, name: string) => database.transaction(async (transaction) => {
        await transaction.lockUser(userId);
        const existingMembership = await transaction.findActiveOwnerMembership(userId);
        if (existingMembership) return existingMembership.organization;

        const organization = await transaction.createOrganization({
            name: `${name}'s Workspace`,
            slug: createPersonalWorkspaceSlug(name),
        });
        await transaction.createOwnerMembership(userId, organization.id);
        return organization;
    });
}
