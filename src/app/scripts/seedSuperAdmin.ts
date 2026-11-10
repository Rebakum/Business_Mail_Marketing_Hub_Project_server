import { AccountType, PlatformRole, UserStatus } from "../../../prisma/generated/prisma/enums";
import { prisma } from "../lib/prisma";
import { envVars } from "../config/env";
import { auth } from "../lib/auth";

interface SeedUser {
    id: string;
    emailVerified: boolean;
    isDeleted: boolean;
    status: UserStatus;
    platformRole: PlatformRole | null;
}

interface ProvisioningDependencies {
    findUser: (email: string) => Promise<SeedUser | null>;
    verifyCredentials: (email: string, password: string) => Promise<{
        userId: string;
        sessionToken: string;
    }>;
    promoteVerifiedUser: (userId: string, email: string) => Promise<boolean>;
    revokeTemporarySession: (sessionToken: string) => Promise<void>;
}

export function createSuperAdminProvisioner(dependencies: ProvisioningDependencies) {
    return async (email: string, password: string): Promise<"already-provisioned" | "provisioned"> => {
        const normalizedEmail = email.toLowerCase().trim();
        const user = await dependencies.findUser(normalizedEmail);

        if (!user) {
            throw new Error("No existing account found; create and verify the account before provisioning.");
        }

        if (user.platformRole === PlatformRole.SUPER_ADMIN) {
            return "already-provisioned";
        }

        if (!user.emailVerified || user.isDeleted || user.status !== UserStatus.ACTIVE) {
            throw new Error("Account must be email-verified, active, and not deleted.");
        }

        const verified = await dependencies.verifyCredentials(normalizedEmail, password);
        if (verified.userId !== user.id) {
            await dependencies.revokeTemporarySession(verified.sessionToken);
            throw new Error("Password verification did not match the requested account.");
        }

        try {
            if (!await dependencies.promoteVerifiedUser(user.id, normalizedEmail)) {
                throw new Error("Account changed during provisioning; no role was assigned.");
            }
        } finally {
            await dependencies.revokeTemporarySession(verified.sessionToken);
        }

        return "provisioned";
    };
}

export async function seedSuperAdmin() {
    const email = envVars.SUPER_ADMIN_EMAIL?.trim();
    const password = envVars.SUPER_ADMIN_PASSWORD;

    if (!email || !password) {
        throw new Error("SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD are required for explicit provisioning.");
    }

    const provision = createSuperAdminProvisioner({
        findUser: (normalizedEmail) =>
            prisma.user.findUnique({
                where: { email: normalizedEmail },
                select: {
                    id: true,
                    emailVerified: true,
                    isDeleted: true,
                    status: true,
                    platformRole: true,
                },
            }),
        verifyCredentials: async (normalizedEmail, secret) => {
            const result = await auth.api.signInEmail({
                body: { email: normalizedEmail, password: secret },
                headers: new Headers(),
            });
            return { userId: result.user.id, sessionToken: result.token };
        },
        promoteVerifiedUser: async (userId, normalizedEmail) => {
            const result = await prisma.user.updateMany({
                where: {
                    id: userId,
                    email: normalizedEmail,
                    emailVerified: true,
                    isDeleted: false,
                    status: UserStatus.ACTIVE,
                },
                data: {
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.SUPER_ADMIN,
                },
            });
            return result.count === 1;
        },
        revokeTemporarySession: async (sessionToken) => {
            await prisma.session.deleteMany({ where: { token: sessionToken } });
        },
    });

    return provision(email, password);
}