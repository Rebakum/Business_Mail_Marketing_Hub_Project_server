import status from "http-status";
import { AppError } from "../../errorHelpers/AppError";

export const VERIFICATION_EMAIL_COOLDOWN_MS = 60_000;
export const VERIFICATION_COOLDOWN_IDENTIFIER_PREFIX = "registration-verification-cooldown:";

export function verificationCooldownIdentifier(email: string): string {
    return `${VERIFICATION_COOLDOWN_IDENTIFIER_PREFIX}${email}`;
}

export interface VerificationCooldownDependencies {
    reserve(email: string, now: Date, expiresAt: Date): Promise<boolean>;
    send(email: string, headers: HeadersInit): Promise<void>;
    now?: () => number;
}

export function createCooldownProtectedVerificationSender(
    dependencies: VerificationCooldownDependencies,
) {
    const now = dependencies.now ?? Date.now;

    return async (email: string, headers: HeadersInit): Promise<void> => {
        const requestedAt = now();
        const reserved = await dependencies.reserve(
            email,
            new Date(requestedAt),
            new Date(requestedAt + VERIFICATION_EMAIL_COOLDOWN_MS),
        );
        if (!reserved) {
            throw new AppError(
                status.TOO_MANY_REQUESTS,
                "Please wait before requesting another verification email.",
            );
        }

        await dependencies.send(email, headers);
    };
}
