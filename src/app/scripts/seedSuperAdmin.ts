import { AccountType, PlatformRole, UserStatus } from "../../../prisma/generated/prisma/enums";
import { prisma } from "../lib/prisma";
import { auth } from "../lib/auth";

type SuperAdmin = {
    id: string;
    email: string;
    accountType: AccountType;
    platformRole: PlatformRole | null;
    status: UserStatus;
    isDeleted: boolean;
    emailVerified: boolean;
};

type SuperAdminConfig = {
    name: string;
    email: string;
    password: string;
};

type ProvisioningDependencies = {
    findUser: (email: string) => Promise<SuperAdmin | null>;
    findExistingSuperAdmin: () => Promise<Pick<SuperAdmin, "email"> | null>;
    verifyCredentials: (config: SuperAdminConfig) => Promise<{ userId: string; sessionToken: string }>;
    createUser: (config: SuperAdminConfig) => Promise<{ id: string; sessionToken?: string }>;
    assignRole: (userId: string, email: string) => Promise<boolean>;
    removeCreatedUser: (userId: string) => Promise<void>;
    removeSession: (token: string) => Promise<void>;
};

export class SuperAdminSeedError extends Error {}

function requiredValue(environment: NodeJS.ProcessEnv, key: string): string {
    const value = environment[key];
    if (!value?.trim()) {
        throw new SuperAdminSeedError(`Missing required environment variable: ${key}.`);
    }
    return value;
}

export function readSuperAdminConfig(environment: NodeJS.ProcessEnv = process.env): SuperAdminConfig {
    const names = ["SUPER_ADMIN_NAME", "SUPER_ADMIN_EMAIL", "SUPER_ADMIN_PASSWORD"] as const;
    const missing = names.filter((key) => !environment[key]?.trim());
    if (missing.length > 0) {
        throw new SuperAdminSeedError(`Missing required environment variable(s): ${missing.join(", ")}.`);
    }

    return {
        name: requiredValue(environment, "SUPER_ADMIN_NAME").trim(),
        email: requiredValue(environment, "SUPER_ADMIN_EMAIL").trim().toLowerCase(),
        password: requiredValue(environment, "SUPER_ADMIN_PASSWORD"),
    };
}

export function createSuperAdminSeed(dependencies: ProvisioningDependencies) {
    return async (config: SuperAdminConfig): Promise<"already-exists" | "created"> => {
        const existing = await dependencies.findUser(config.email);
        if (existing) {
            if (
                existing.accountType !== AccountType.STAFF ||
                existing.platformRole !== PlatformRole.SUPER_ADMIN ||
                existing.status !== UserStatus.ACTIVE ||
                existing.isDeleted ||
                !existing.emailVerified
            ) {
                throw new SuperAdminSeedError(
                    "The configured Super Admin email belongs to an account with conflicting role or status; no changes were made.",
                );
            }

            let verification: { userId: string; sessionToken: string };
            try {
                verification = await dependencies.verifyCredentials(config);
            } catch {
                throw new SuperAdminSeedError(
                    "Configured Super Admin credentials could not be verified; no changes were made.",
                );
            }

            try {
                await dependencies.removeSession(verification.sessionToken);
            } catch {
                throw new SuperAdminSeedError(
                    "Super Admin credentials were verified, but the temporary verification session could not be removed.",
                );
            }

            if (verification.userId !== existing.id) {
                throw new SuperAdminSeedError(
                    "Configured Super Admin credentials resolved to a different account; no changes were made.",
                );
            }
            return "already-exists";
        }

        const otherAdmin = await dependencies.findExistingSuperAdmin();
        if (otherAdmin) {
            throw new SuperAdminSeedError(
                "A different Super Admin account already exists; no account was created.",
            );
        }

        let created: { id: string; sessionToken?: string } | undefined;
        try {
            created = await dependencies.createUser(config);
            if (created.sessionToken) {
                await dependencies.removeSession(created.sessionToken);
            }
            if (!await dependencies.assignRole(created.id, config.email)) {
                throw new Error("Role assignment did not affect the newly created user.");
            }
            return "created";
        } catch {
            if (created) {
                try {
                    if (created.sessionToken) await dependencies.removeSession(created.sessionToken);
                    await dependencies.removeCreatedUser(created.id);
                } catch {
                    throw new SuperAdminSeedError(
                        "Admin creation failed and cleanup could not be confirmed; inspect the local database before retrying.",
                    );
                }
            }
            throw new SuperAdminSeedError("Admin creation failed; no credentials were logged.");
        }
    };
}

export async function seedSuperAdmin(): Promise<"already-exists" | "created"> {
    if (process.env.NODE_ENV === "production") {
        throw new SuperAdminSeedError("Super Admin seeding is disabled in production.");
    }

    const config = readSuperAdminConfig();
    const seed = createSuperAdminSeed({
        findUser: (email) => prisma.user.findUnique({
            where: { email },
            select: {
                id: true,
                email: true,
                accountType: true,
                platformRole: true,
                status: true,
                isDeleted: true,
                emailVerified: true,
            },
        }),
        findExistingSuperAdmin: async () => {
            const existing = await prisma.user.findFirst({
                where: { platformRole: PlatformRole.SUPER_ADMIN },
                select: { email: true },
            });
            return existing;
        },
        verifyCredentials: async ({ email, password }) => {
            const result = await auth.api.signInEmail({
                body: { email, password },
                headers: new Headers(),
            });
            if (!result.user?.id || !result.token) {
                throw new Error("Better Auth did not return a verifiable Super Admin session.");
            }
            return { userId: result.user.id, sessionToken: result.token };
        },
        createUser: async ({ name, email, password }) => {
            const result = await auth.api.signUpEmail({
                body: { name, email, password },
                headers: new Headers(),
            });
            if (!result.user?.id) {
                throw new Error("Better Auth did not return the created user.");
            }
            return { id: result.user.id, sessionToken: result.token ?? undefined };
        },
        assignRole: async (id, email) => {
            const result = await prisma.user.updateMany({
                where: {
                    id,
                    email,
                    accountType: AccountType.CUSTOMER,
                    platformRole: null,
                    status: UserStatus.ACTIVE,
                    isDeleted: false,
                },
                data: {
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.SUPER_ADMIN,
                    emailVerified: true,
                },
            });
            return result.count === 1;
        },
        removeCreatedUser: async (id) => {
            await prisma.user.deleteMany({
                where: {
                    id,
                    accountType: AccountType.CUSTOMER,
                    platformRole: null,
                    status: UserStatus.ACTIVE,
                    isDeleted: false,
                },
            });
        },
        removeSession: async (token) => {
            await prisma.session.deleteMany({ where: { token } });
        },
    });

    return seed(config);
}
