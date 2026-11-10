import { randomBytes } from "crypto";

/**
 * generateTempPassword
 *
 * Generates a cryptographically secure temporary password for
 * admin-created staff accounts (Executive Admins, Employees).
 *
 * Format: 12-char base64url string + fixed suffix to meet typical
 * password complexity requirements (uppercase + number + special).
 *
 * Example output: "aB3xKm9qRw2L@1"
 *
 * NOTE: In production this should be delivered via email. For now,
 * it is returned in the API response so the creating admin can relay it.
 */
export const generateTempPassword = (): string => {
    // 9 random bytes → 12 base64url chars (no padding, URL-safe)
    const random = randomBytes(9).toString("base64url");

    // Append a fixed complexity suffix: uppercase, digit, special char
    // This guarantees Better-Auth / any future password validator is satisfied.
    const suffix = "A1!";

    return `${random}${suffix}`;
};
