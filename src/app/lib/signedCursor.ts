import { createHmac, timingSafeEqual } from "node:crypto";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";

export function signCursor(payload: unknown, key: string): string {
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = createHmac("sha256", key).update(encodedPayload).digest("base64url");
    return `${encodedPayload}.${signature}`;
}

export function verifySignedCursor(
    cursor: string,
    key: string,
    errorMessage = "Pagination cursor is invalid or expired.",
): unknown {
    const parts = cursor.split(".");
    if (parts.length !== 2) throw new AppError(status.BAD_REQUEST, errorMessage);
    const [encodedPayload, signature] = parts;
    let supplied: Buffer;
    let payload: unknown;
    try {
        supplied = Buffer.from(signature, "base64url");
        payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    } catch {
        throw new AppError(status.BAD_REQUEST, errorMessage);
    }

    const expected = createHmac("sha256", key).update(encodedPayload).digest();
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        throw new AppError(status.BAD_REQUEST, errorMessage);
    }
    return payload;
}
