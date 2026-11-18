import { NextFunction, Request, Response } from "express";
import { envVars } from "@/app/config/env";
import { getAuthRateLimitConfig } from "@/app/lib/authRateLimitConfig";

interface RateLimitOptions {
    max: number;
    windowMs: number;
    message: string;
    keySelectors?: Array<(req: Request) => string | null>;
}

interface RateLimitEntry {
    count: number;
    resetAt: number;
}

const MAX_TRACKED_CLIENTS = 10_000;

export const createAuthRateLimiter = ({ max, windowMs, message, keySelectors }: RateLimitOptions) => {
    const clients = new Map<string, RateLimitEntry>();
    let requestsSinceCleanup = 0;

    return (req: Request, res: Response, next: NextFunction): void => {
        const now = Date.now();
        const clientIp = req.ip || req.socket.remoteAddress || "unknown";
        const selectedKeys = keySelectors?.map((selectKey) => selectKey(req)).filter(
            (key): key is string => key !== null,
        ) ?? [clientIp];
        const keys = [...new Set(selectedKeys)];
        const blockedEntries = keys
            .map((key) => clients.get(key))
            .filter((entry): entry is RateLimitEntry => Boolean(entry && entry.resetAt > now && entry.count >= max));

        if (blockedEntries.length > 0) {
            const retryAfter = Math.max(
                1,
                Math.ceil((Math.min(...blockedEntries.map(({ resetAt }) => resetAt)) - now) / 1000),
            );
            res.setHeader("Retry-After", String(retryAfter));
            res.setHeader("RateLimit-Limit", String(max));
            res.setHeader("RateLimit-Remaining", "0");
            res.setHeader("RateLimit-Reset", String(retryAfter));
            res.status(429).json({
                success: false,
                error: {
                    code: "RATE_LIMITED",
                    message,
                },
            });
            return;
        }

        const newKeys = keys.filter((key) => {
            const entry = clients.get(key);
            return !entry || entry.resetAt <= now;
        });
        if (newKeys.length > 0 && clients.size + newKeys.length > MAX_TRACKED_CLIENTS) {
            for (const [key, tracked] of clients) {
                if (tracked.resetAt <= now) clients.delete(key);
            }
            if (clients.size + newKeys.length > MAX_TRACKED_CLIENTS) {
                res.setHeader("Retry-After", String(Math.ceil(windowMs / 1000)));
                res.status(503).json({
                    success: false,
                    error: {
                        code: "RATE_LIMIT_UNAVAILABLE",
                        message: "Authentication is temporarily unavailable. Please try again later.",
                    },
                });
                return;
            }
        }

        let remaining = max;
        let resetAt = now + windowMs;
        for (const key of keys) {
            const entry = clients.get(key);
            if (!entry || entry.resetAt <= now) {
                clients.set(key, { count: 1, resetAt: now + windowMs });
            } else {
                entry.count += 1;
            }
            const currentEntry = clients.get(key);
            if (currentEntry) {
                remaining = Math.min(remaining, max - currentEntry.count);
                resetAt = Math.min(resetAt, currentEntry.resetAt);
            }
        }
        if (keys.length > 0) {
            const resetAfter = Math.max(1, Math.ceil((resetAt - now) / 1000));
            res.setHeader("RateLimit-Limit", String(max));
            res.setHeader("RateLimit-Remaining", String(Math.max(0, remaining)));
            res.setHeader("RateLimit-Reset", String(resetAfter));
        }

        requestsSinceCleanup += 1;
        if (requestsSinceCleanup >= 256) {
            for (const [key, tracked] of clients) {
                if (tracked.resetAt <= now) clients.delete(key);
            }
            requestsSinceCleanup = 0;
        }

        next();
    };
};

const authRateLimitConfig = getAuthRateLimitConfig(envVars.NODE_ENV);

export const loginRateLimit = createAuthRateLimiter({
    max: authRateLimitConfig.login.max,
    windowMs: authRateLimitConfig.login.window * 1000,
    message: "Too many login attempts. Please try again later.",
});

const verificationRequestRateLimit = createAuthRateLimiter({
    max: authRateLimitConfig.registration.max,
    windowMs: authRateLimitConfig.registration.window * 1000,
    message: "Too many registration attempts. Please try again later.",
    keySelectors: [
        (req) => `ip:${req.ip || req.socket.remoteAddress || "unknown"}`,
        (req) => {
            const body = req.body as { email?: unknown } | undefined;
            return typeof body?.email === "string" && body.email.trim()
                ? `email:${body.email.trim().toLowerCase()}`
                : null;
        },
    ],
});

export const registrationRateLimit = verificationRequestRateLimit;
export { verificationRequestRateLimit };
