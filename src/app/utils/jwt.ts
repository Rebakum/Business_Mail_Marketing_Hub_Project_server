import jwt, { JwtPayload, SignOptions, VerifyOptions } from "jsonwebtoken";

/**
 * 3 steps:
 *  a - createToken()
 *  b - vefiryToken()
 *  c - decodedToken()
 */

// ---------- create token ----------
export const createToken = (
    payload: JwtPayload,
    secret: string,
    options: SignOptions
): string => {
    return jwt.sign(payload, secret, { algorithm: "HS256", ...options });
};

// ---------- verify token ----------
type VerifyResult =
    | { success: true; data: JwtPayload }
    | { success: false; message: string };

export const vefiryToken = (token: string, secret: string): VerifyResult => {
    try {
        const decoded = jwt.verify(token, secret, {
            algorithms: ["HS256"], // pin the algorithm — defends against alg-confusion attacks
        } as VerifyOptions) as JwtPayload;

        return { success: true, data: decoded };
    } catch (error: any) {
        // Never return the raw jsonwebtoken error object — it can end up
        // serialized into an API response somewhere down the line.
        // Only "expired" is safe/useful to distinguish for the client;
        // everything else collapses to a generic message.
        return {
            success: false,
            message: error?.name === "TokenExpiredError" ? "Token expired" : "Invalid token",

        };
    }
};

// ---------- decode token (no signature check — for inspection only, never trust for auth) ----------
export const decodedToken = (token: string): JwtPayload | null => {
    try {
        return jwt.decode(token) as JwtPayload;
    } catch {
        return null;
    }
};