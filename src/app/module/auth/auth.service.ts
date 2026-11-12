
import { AppError } from "@/app/errorHelpers/AppError";
import { auth } from "@/app/lib/auth";
import { prisma } from "@/app/lib/prisma";
import { IRegisterUserPayload } from "@/app/validations/registration.validation";
import status from "http-status";
import { UserStatus } from "../../../../prisma/generated/prisma/enums";
import { tokenLifecycle } from "@/app/lib/tokenLifecycle";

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

async function cleanupOrphanedUser(userId: string) {
    // Best-effort cleanup — if this itself fails, log loudly for manual intervention.
    try {
        await prisma.user.delete({ where: { id: userId } });
        // Cascades to Session, Account, Membership via onDelete: Cascade
        console.info("[SIGNUP_ROLLBACK] Cleaned up orphaned user.");
    } catch (cleanupError) {
        console.error(
            "[SIGNUP_ROLLBACK_FAILED] Could not clean up orphaned user. Manual DB intervention required.",
            { errorName: cleanupError instanceof Error ? cleanupError.name : "UnknownError" }
        );
        // In production: fire an alert here (Sentry, Slack webhook, etc.)
        // This is exactly the kind of "operational alert" case from your spec's 7.43.
    }
}

export const AuthService = {

    // ------------------registration 
    async registerSoloUser(payload: IRegisterUserPayload, headers: HeadersInit) {
        const { name, email, password } = payload;
        const normalizedEmail = email.toLowerCase().trim();

        // ── Step 1: Create the auth user via Better-Auth ──────────────────
        let authData;
        try {
            authData = await auth.api.signUpEmail({
                body: { name, email: normalizedEmail, password },
                headers,
            });
        } catch (error: any) {
            // Duplicate email, weak password, etc. — nothing to roll back yet.
            throw new AppError(
                error?.status ?? status.BAD_REQUEST,
                error?.body?.message || error?.message || "Registration failed"
            );
        }

        if (!authData?.user) {
            throw new AppError(status.BAD_REQUEST, "Failed to register user");
        }

        const userId = authData.user.id;

        // ── Step 2: Create their personal org + membership ────────────────
        let organization;
        try {
            organization = await prisma.$transaction(async (tx) => {
                const org = await tx.organization.create({
                    data: { name: `${name}'s Workspace` },
                });

                await tx.membership.create({
                    data: {
                        userId,
                        organizationId: org.id,
                        role: "OWNER",
                        joinedAt: new Date(),
                    },
                });

                return org;
            });
        } catch (error) {
            // ── Step 3: Compensate — don't leave an orphaned auth user ─────
            console.error("[SIGNUP_FAILURE] Personal workspace creation failed.", {
                errorName: error instanceof Error ? error.name : "UnknownError",
            });
            await cleanupOrphanedUser(userId);

            throw new AppError(
                status.INTERNAL_SERVER_ERROR,
                "Registration could not be completed. Please try again."
            );
        }

        return {
            user: {
                id: authData.user.id,
                name: authData.user.name,
                email: authData.user.email,
                emailVerified: authData.user.emailVerified,
            },
            organization: {
                id: organization.id,
                name: organization.name,
            },
        };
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
                accountType: existingUser.accountType,
                platformRole: existingUser.platformRole,
                status: existingUser.status,
            },
            ...tokens,
            token: authData.token, // Better-Auth's own session token, if you still want to set that cookie too
        };
    },

    async refreshTokens(refreshToken: string | undefined) {
        if (!refreshToken) {
            throw new AppError(status.UNAUTHORIZED, "Session expired or invalid. Please log in again.");
        }
        return tokenLifecycle.refresh(refreshToken);
    },

};