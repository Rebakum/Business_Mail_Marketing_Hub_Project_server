import status from "http-status";
import { AccountType, PlatformRole } from "../../../../prisma/generated/prisma/enums";
import { AppError } from "../../errorHelpers/AppError";
import type { IRegisterUserPayload } from "../../validations/registration.validation";

export interface RegistrationUser {
    id: string;
    name: string;
    email: string;
    emailVerified: boolean;
    accountType: AccountType;
    platformRole: PlatformRole | null;
}

export interface RegistrationWorkspace {
    id: string;
    name: string;
}

export interface RegistrationFlowDependencies {
    assertMailTransportConfigured(): void;
    cleanupExpiredUnverifiedUsers(): Promise<void>;
    findUserByEmail(email: string): Promise<RegistrationUser | null>;
    createUser(payload: IRegisterUserPayload, headers: HeadersInit): Promise<RegistrationUser>;
    ensureWorkspace(userId: string, name: string): Promise<RegistrationWorkspace>;
    sendVerificationEmail(email: string, headers: HeadersInit): Promise<void>;
    rollbackSignup(userId: string, email: string): Promise<void>;
    logRollbackFailure(error: unknown): void;
}

export interface RegistrationFlowResult {
    user: RegistrationUser;
    organization: RegistrationWorkspace | null;
    verificationSent: boolean;
    created: boolean;
}

const verificationDeliveryMessage = "We could not send the verification email. Please try again later.";

function isMailHubCustomer(user: RegistrationUser): boolean {
    return user.accountType === AccountType.CUSTOMER && user.platformRole === null;
}

function accountExistsError(): AppError {
    return new AppError(status.CONFLICT, "An account with this email already exists. Please log in.");
}

export function createRegistrationFlow(dependencies: RegistrationFlowDependencies) {
    async function handleExistingUser(
        user: RegistrationUser,
        email: string,
        headers: HeadersInit,
    ): Promise<RegistrationFlowResult> {
        if (user.emailVerified || !isMailHubCustomer(user)) {
            throw accountExistsError();
        }

        await sendExistingUserVerification(dependencies, email, headers);
        return {
            user,
            organization: null,
            verificationSent: true,
            created: false,
        };
    }

    return {
        async register(
            payload: IRegisterUserPayload,
            headers: HeadersInit,
        ): Promise<RegistrationFlowResult> {
            const email = payload.email.toLowerCase().trim();
            const existingUser = await dependencies.findUserByEmail(email);
            if (existingUser && (existingUser.emailVerified || !isMailHubCustomer(existingUser))) {
                throw accountExistsError();
            }

            dependencies.assertMailTransportConfigured();
            await dependencies.cleanupExpiredUnverifiedUsers();

            const userAfterCleanup = await dependencies.findUserByEmail(email);
            if (userAfterCleanup) return handleExistingUser(userAfterCleanup, email, headers);

            let user: RegistrationUser;
            try {
                user = await dependencies.createUser(payload, headers);
            } catch (error) {
                const racedUser = await dependencies.findUserByEmail(email);
                if (racedUser) return handleExistingUser(racedUser, email, headers);

                const authError = error as {
                    status?: number;
                    body?: { message?: string };
                    message?: string;
                };
                throw new AppError(
                    authError.status ?? status.BAD_REQUEST,
                    authError.body?.message || authError.message || "Registration failed",
                    "",
                    error,
                );
            }

            let organization: RegistrationWorkspace;
            try {
                organization = await dependencies.ensureWorkspace(user.id, payload.name);
            } catch (error) {
                await rollbackSignup(dependencies, user.id, email);
                throw new AppError(status.INTERNAL_SERVER_ERROR, "Registration could not be completed. Please try again.", "", error);
            }

            try {
                await dependencies.sendVerificationEmail(email, headers);
            } catch (error) {
                await rollbackSignup(dependencies, user.id, email);
                throw new AppError(status.SERVICE_UNAVAILABLE, verificationDeliveryMessage, "", error);
            }

            return {
                user,
                organization,
                verificationSent: true,
                created: true,
            };
        },

        async resend(email: string, headers: HeadersInit): Promise<boolean> {
            const normalizedEmail = email.toLowerCase().trim();
            const user = await dependencies.findUserByEmail(normalizedEmail);
            if (!user || user.emailVerified || !isMailHubCustomer(user)) return false;

            dependencies.assertMailTransportConfigured();
            await dependencies.cleanupExpiredUnverifiedUsers();
            const currentUser = await dependencies.findUserByEmail(normalizedEmail);
            if (!currentUser || currentUser.emailVerified || !isMailHubCustomer(currentUser)) {
                return false;
            }

            await sendExistingUserVerification(dependencies, normalizedEmail, headers);
            return true;
        },
    };
}

async function rollbackSignup(
    dependencies: RegistrationFlowDependencies,
    userId: string,
    email: string,
): Promise<void> {
    try {
        await dependencies.rollbackSignup(userId, email);
    } catch (error) {
        dependencies.logRollbackFailure(error);
    }
}

async function sendExistingUserVerification(
    dependencies: RegistrationFlowDependencies,
    email: string,
    headers: HeadersInit,
): Promise<void> {
    try {
        await dependencies.sendVerificationEmail(email, headers);
    } catch (error) {
        if (error instanceof AppError && error.statusCode === status.TOO_MANY_REQUESTS) {
            throw error;
        }
        throw new AppError(status.SERVICE_UNAVAILABLE, verificationDeliveryMessage, "", error);
    }
}

export { verificationDeliveryMessage };
