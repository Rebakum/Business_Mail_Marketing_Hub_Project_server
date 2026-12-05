
import { randomUUID } from "node:crypto";
import { AppError } from "@/app/errorHelpers/AppError";
import { auth } from "@/app/lib/auth";
import { prisma } from "@/app/lib/prisma";
import { envVars } from "@/app/config/env";
import { IRegisterUserPayload } from "@/app/validations/registration.validation";
import status from "http-status";
import { AccountType, PlatformRole, UserStatus } from "../../../../prisma/generated/prisma/enums";
import { tokenLifecycle } from "@/app/lib/tokenLifecycle";
import { isAuthVerificationEmailConfigured } from "@/app/lib/authVerificationEmail";
import {
    createCleanupOrphanedSignup,
    createEnsurePersonalWorkspace,
} from "./personalWorkspace";
import { createRegistrationFlow } from "./registrationFlow";
import {
    createCooldownProtectedVerificationSender,
    verificationCooldownIdentifier,
    VERIFICATION_COOLDOWN_IDENTIFIER_PREFIX,
} from "./verificationEmailCooldown";
import { createExpiredUnverifiedSignupCleanup } from "./expiredUnverifiedCleanup";
import { assertUserEmailVerified } from "./loginVerificationPolicy";

const verificationCallbackUrl = `${envVars.FRONTEND_URL}/login?verified=1`;
const verificationMailConfig = {
    host: envVars.AUTH_SMTP_HOST,
    port: envVars.AUTH_SMTP_PORT,
    secure: envVars.AUTH_SMTP_SECURE,
    username: envVars.AUTH_SMTP_USERNAME,
    password: envVars.AUTH_SMTP_PASSWORD,
    from: envVars.AUTH_EMAIL_FROM,
};

const ensurePersonalWorkspace = createEnsurePersonalWorkspace({
    transaction: (operation) => prisma.$transaction((transaction) => operation({
        lockUser: async (userId) => {
            await transaction.$queryRaw<Array<{ locked: boolean }>>`
                SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0)) IS NULL AS "locked"
            `;
        },
        findActiveOwnerMembership: (userId) => transaction.membership.findFirst({
            where: {
                userId,
                removedAt: null,
                role: "OWNER",
                organization: { isDeleted: false },
            },
            select: { organization: { select: { id: true, name: true, slug: true } } },
        }),
        createOrganization: (data) => transaction.organization.create({ data }),
        createOwnerMembership: async (userId, organizationId) => {
            await transaction.membership.create({
                data: { userId, organizationId, role: "OWNER", joinedAt: new Date() },
                select: { id: true },
            });
        },
    })),
});

async function provisionPersonalWorkspace(
    userId: string,
    name: string,
    flow: "REGISTER" | "LEGACY_LOGIN" | "SUPER_ADMIN_ORGANIZATION_LISTING",
) {
    try {
        return await ensurePersonalWorkspace(userId, name);
    } catch (error) {
        console.error(`[PERSONAL_WORKSPACE_${flow}_FAILED]`, {
            errorName: error instanceof Error ? error.name : "UnknownError",
        });
        throw error;
    }
}

const cleanupOrphanedUser = createCleanupOrphanedSignup({
    transaction: (operation) => prisma.$transaction((transaction) => operation({
        listMembershipOrganizationIds: async (userId) => {
            const memberships = await transaction.membership.findMany({
                where: { userId },
                select: { organizationId: true },
            });
            return memberships.map(({ organizationId }) => organizationId);
        },
        deleteVerificationRecords: async (email) => {
            await transaction.verification.deleteMany({
                where: { identifier: { in: [email, verificationCooldownIdentifier(email)] } },
            });
        },
        deleteSessions: async (userId) => {
            await transaction.session.deleteMany({ where: { userId } });
        },
        deleteAccounts: async (userId) => {
            await transaction.account.deleteMany({ where: { userId } });
        },
        deleteMemberships: async (userId) => {
            await transaction.membership.deleteMany({ where: { userId } });
        },
        deleteOrganizations: async (organizationIds) => {
            if (organizationIds.length > 0) {
                await transaction.organization.deleteMany({
                    where: { id: { in: organizationIds }, members: { none: {} } },
                });
            }
        },
        deleteUser: async (userId) => {
            await transaction.user.deleteMany({ where: { id: userId } });
        },
    })),
});

const cleanupExpiredUnverifiedSignupRows = createExpiredUnverifiedSignupCleanup({
    findExpiredCandidates: (cutoff) => prisma.user.findMany({
        where: {
            createdAt: { lt: cutoff },
            emailVerified: false,
            accountType: AccountType.CUSTOMER,
            platformRole: null,
            isDeleted: false,
            email: { not: "admin@example.com", mode: "insensitive" },
        },
        select: { id: true, email: true },
    }),
    transaction: (operation) => prisma.$transaction((transaction) => operation({
        lockUser: async (userId) => {
            await transaction.$queryRaw<Array<{ locked: boolean }>>`
                SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0)) IS NULL AS "locked"
            `;
            await transaction.$queryRaw<Array<{ id: string }>>`
                SELECT id FROM "user" WHERE id = ${userId} FOR UPDATE
            `;
        },
        findEligibleUser: (userId, cutoff) => transaction.user.findFirst({
            where: {
                id: userId,
                createdAt: { lt: cutoff },
                emailVerified: false,
                accountType: AccountType.CUSTOMER,
                platformRole: null,
                isDeleted: false,
                email: { not: "admin@example.com", mode: "insensitive" },
            },
            select: { id: true, email: true },
        }),
        hasSessions: async (userId) => (await transaction.session.findFirst({
            where: { userId },
            select: { id: true },
        })) !== null,
        hasMailHubData: async (userId) => {
            const memberships = await transaction.membership.findMany({
                where: { userId },
                select: { organizationId: true },
            });
            const organizationIds = memberships.map(({ organizationId }) => organizationId);
            const organizationData = organizationIds.length > 0
                ? await transaction.organization.findFirst({
                    where: {
                        id: { in: organizationIds },
                        OR: [
                            { campaigns: { some: {} } },
                            { mailboxes: { some: {} } },
                            { contactLists: { some: {} } },
                            { suppressions: { some: {} } },
                            { unsubscribeTokens: { some: {} } },
                            { mailHubSettings: { isNot: null } },
                            { auditLogs: { some: {} } },
                            { invitations: { some: {} } },
                            { subscription: { isNot: null } },
                        ],
                    },
                    select: { id: true },
                })
                : null;
            if (organizationData) return true;

            const [contact, mailbox, campaign, auditLog, notification, invitation] = await Promise.all([
                transaction.contact.findFirst({
                    where: { organizationId: { in: organizationIds } },
                    select: { id: true },
                }),
                transaction.mailbox.findFirst({ where: { createdById: userId }, select: { id: true } }),
                transaction.campaign.findFirst({ where: { createdById: userId }, select: { id: true } }),
                transaction.auditLog.findFirst({ where: { actorUserId: userId }, select: { id: true } }),
                transaction.notification.findFirst({ where: { userId }, select: { id: true } }),
                transaction.invitation.findFirst({ where: { invitedById: userId }, select: { id: true } }),
            ]);
            return Boolean(contact || mailbox || campaign || auditLog || notification || invitation);
        },
        deleteSignupData: async (user) => {
            const memberships = await transaction.membership.findMany({
                where: { userId: user.id },
                select: { organizationId: true },
            });
            const organizationIds = memberships.map(({ organizationId }) => organizationId);
            await transaction.verification.deleteMany({
                where: {
                    identifier: {
                        in: [user.email, verificationCooldownIdentifier(user.email)],
                    },
                },
            });
            await transaction.session.deleteMany({ where: { userId: user.id } });
            await transaction.account.deleteMany({ where: { userId: user.id } });
            await transaction.membership.deleteMany({ where: { userId: user.id } });
            if (organizationIds.length > 0) {
                await transaction.organization.deleteMany({
                    where: { id: { in: organizationIds }, members: { none: {} } },
                });
            }
            await transaction.user.deleteMany({
                where: {
                    id: user.id,
                    emailVerified: false,
                    accountType: AccountType.CUSTOMER,
                    platformRole: null,
                    isDeleted: false,
                    email: { not: "admin@example.com", mode: "insensitive" },
                },
            });
        },
    })),
});

async function cleanupExpiredUnverifiedUsers(): Promise<void> {
    await prisma.verification.deleteMany({
        where: {
            identifier: { startsWith: VERIFICATION_COOLDOWN_IDENTIFIER_PREFIX },
            expiresAt: { lte: new Date() },
        },
    });
    await cleanupExpiredUnverifiedSignupRows();
}

const sendVerificationEmailWithCooldown = createCooldownProtectedVerificationSender({
    reserve: async (email, now, expiresAt) => prisma.$transaction(async (transaction) => {
        const identifier = verificationCooldownIdentifier(email);
        await transaction.$queryRaw<Array<{ locked: boolean }>>`
            SELECT pg_advisory_xact_lock(hashtextextended(${identifier}, 0)) IS NULL AS "locked"
        `;
        const existingMarker = await transaction.verification.findFirst({
            where: { identifier, expiresAt: { gt: now } },
            select: { id: true },
        });
        if (existingMarker) return false;

        await transaction.verification.deleteMany({ where: { identifier } });
        await transaction.verification.create({
            data: {
                identifier,
                value: randomUUID(),
                expiresAt,
            },
            select: { id: true },
        });
        return true;
    }),
    send: async (email, headers) => {
        await auth.api.sendVerificationEmail({
            body: { email, callbackURL: verificationCallbackUrl },
            headers,
        });
    },
});

function assertVerificationMailConfigured(): void {
    if (!isAuthVerificationEmailConfigured(verificationMailConfig)) {
        throw new AppError(
            status.SERVICE_UNAVAILABLE,
            "We could not send the verification email. Please try again later.",
        );
    }
}

async function findRegistrationUser(email: string) {
    return prisma.user.findFirst({
        where: { email: { equals: email, mode: "insensitive" } },
        select: {
            id: true,
            name: true,
            email: true,
            emailVerified: true,
            accountType: true,
            platformRole: true,
        },
    });
}

const registrationFlow = createRegistrationFlow({
    assertMailTransportConfigured: assertVerificationMailConfigured,
    cleanupExpiredUnverifiedUsers,
    findUserByEmail: findRegistrationUser,
    createUser: async (payload, headers) => {
        const authData = await auth.api.signUpEmail({
            body: {
                name: payload.name,
                email: payload.email,
                password: payload.password,
                callbackURL: verificationCallbackUrl,
            },
            headers,
        });
        const user = await findRegistrationUser(payload.email);
        if (!authData?.user || !user) {
            throw new Error("Authentication user was not persisted.");
        }
        return user;
    },
    ensureWorkspace: (userId, name) => provisionPersonalWorkspace(userId, name, "REGISTER"),
    sendVerificationEmail: sendVerificationEmailWithCooldown,
    rollbackSignup: cleanupOrphanedUser,
    logRollbackFailure: (error) => console.error("[SIGNUP_ROLLBACK_FAILED] Could not clean up an incomplete signup.", {
        errorName: error instanceof Error ? error.name : "UnknownError",
    }),
});

// const buildTokenPayload = (user: {
//     id: string;
//     role: UserRole;
//     name: string;
//     email: string;
//     status: UserStatus;
//     isDeleted: boolean;
//     emailVerified: boolean;
// }): AccessTokenPayload => ({
//     userId: user.id,
//     role: user.role,
//     name: user.name,
//     email: user.email,
//     status: user.status,
//     isDeleted: user.isDeleted,
//     emailVerified: user.emailVerified,
// });

export const AuthService = {

    // ------------------registration 
    async registerSoloUser(payload: IRegisterUserPayload, headers: HeadersInit) {
        return registrationFlow.register(payload, headers);
    },

    async resendVerificationEmail(email: string, headers: HeadersInit) {
        return registrationFlow.resend(email, headers);
    },

    //-------------------login
    async loginUser(payload: ILoginUserPayload, headers: HeadersInit) {
        const { email, password } = payload;
        const normalizedEmail = email.toLowerCase().trim();

        // 1. Confirm user exists and isn't blocked/deleted before touching Better-Auth
        const existingUser = await prisma.user.findUnique({
            where: { email: normalizedEmail },
        });

        if (!existingUser) {
            throw new AppError(status.UNAUTHORIZED, "Invalid email or password");
        }

        if (existingUser.isDeleted || existingUser.status !== UserStatus.ACTIVE) {
            throw new AppError(status.FORBIDDEN, "This account is no longer active");
        }
        assertUserEmailVerified(existingUser.emailVerified);

        // 2. Verify password via Better-Auth — this also creates the session (IP/UA captured)
        let authData;
        try {
            authData = await auth.api.signInEmail({
                body: { email: normalizedEmail, password },
                headers,
            });

        } catch (error) {
            console.warn("[AUTH] Better Auth sign-in failed.", {
                errorName: error instanceof Error ? error.name : "UnknownError",
            });
            throw new AppError(status.UNAUTHORIZED, "Invalid email or password");
        }

        if (!authData?.user) {
            throw new AppError(status.UNAUTHORIZED, "Invalid email or password");
        }

        if (existingUser.accountType === AccountType.CUSTOMER) {
            try {
                await provisionPersonalWorkspace(existingUser.id, existingUser.name, "LEGACY_LOGIN");
            } catch (error) {
                await prisma.session.deleteMany({ where: { token: authData.token } });
                throw error;
            }
        }

        const session = await prisma.session.findUnique({
            where: { token: authData.token },
            select: { id: true },
        });
        if (!session) {
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Login session could not be established.");
        }

        let tokens;
        try {
            tokens = await tokenLifecycle.issue(session.id);
        } catch (error) {
            await prisma.session.deleteMany({ where: { id: session.id } });
            throw error;
        }

        // 4. Update lastLogin
        await prisma.user.update({
            where: { id: existingUser.id },
            data: { lastLogin: new Date() },
        });

        return {
            user: {
                id: existingUser.id,
                name: existingUser.name,
                email: existingUser.email,
                emailVerified: existingUser.emailVerified,
                accountType: existingUser.accountType,
                platformRole: existingUser.platformRole,
                status: existingUser.status,
            },
            ...tokens,
            token: authData.token, // Better-Auth's own session token, if you still want to set that cookie too
        };
    },

    async ensureSuperAdminPersonalWorkspace(userId: string) {
        const user = await prisma.user.findFirst({
            where: {
                id: userId,
                accountType: AccountType.STAFF,
                platformRole: PlatformRole.SUPER_ADMIN,
                status: UserStatus.ACTIVE,
                isDeleted: false,
            },
            select: { id: true, name: true },
        });
        if (!user) {
            throw new AppError(status.FORBIDDEN, "An active Super Admin account is required.");
        }
        return provisionPersonalWorkspace(user.id, user.name, "SUPER_ADMIN_ORGANIZATION_LISTING");
    },

    async refreshTokens(refreshToken: string | undefined) {
        if (!refreshToken) {
            throw new AppError(status.UNAUTHORIZED, "Session expired or invalid. Please log in again.");
        }
        return tokenLifecycle.refresh(refreshToken);
    },

};