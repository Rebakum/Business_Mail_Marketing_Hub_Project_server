import status from "http-status";
import { AppError } from "../../errorHelpers/AppError";

export function assertUserEmailVerified(emailVerified: boolean): void {
    if (!emailVerified) {
        throw new AppError(status.FORBIDDEN, "Please verify your email before signing in.");
    }
}
