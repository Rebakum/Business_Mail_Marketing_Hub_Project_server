import { NextFunction, Request, Response } from "express";
import { envVars } from "@/app/config/env";
import { getAuthRateLimitConfig } from "@/app/lib/authRateLimitConfig";

interface RateLimitOptions {
    max: number;
    windowMs: number;
    message: string;
}

interface RateLimitEntry {
    count: number;
    resetAt: number;
}

const MAX_TRACKED_CLIENTS = 10_000;

export const createAuthRateLimiter = ({ max, windowMs, message }: RateLimitOptions) => {
    const clients = new Map<string, RateLimitEntry>();
    let requestsSinceCleanup = 0;

    return (req: Request, res: Response, next: NextFunction): void => {
        const now = Date.now();
        const clientIp = req.ip || req.socket.remoteAddress || "unknown";
        const entry = clients.get(clientIp);

        if (!entry || entry.resetAt <= now) {
            if (!entry && clients.size >= MAX_TRACKED_CLIENTS) {
                for (const [ip, tracked] of clients) {
                    if (tracked.resetAt <= now) clients.delete(ip);
                }

                if (clients.size >= MAX_TRACKED_CLIENTS) {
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
            clients.set(clientIp, { count: 1, resetAt: now + windowMs });
        } else if (entry.count >= max) {
            const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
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
        } else {
            entry.count += 1;
            clients.set(clientIp, entry);
        }

        const currentEntry = clients.get(clientIp);
        if (currentEntry) {
            const resetAfter = Math.max(1, Math.ceil((currentEntry.resetAt - now) / 1000));
            res.setHeader("RateLimit-Limit", String(max));
            res.setHeader("RateLimit-Remaining", String(Math.max(0, max - currentEntry.count)));
            res.setHeader("RateLimit-Reset", String(resetAfter));
        }

        requestsSinceCleanup += 1;
        if (requestsSinceCleanup >= 256) {
            for (const [ip, tracked] of clients) {
                if (tracked.resetAt <= now) clients.delete(ip);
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

export const registrationRateLimit = createAuthRateLimiter({
    max: authRateLimitConfig.registration.max,
    windowMs: authRateLimitConfig.registration.window * 1000,
    message: "Too many registration attempts. Please try again later.",
});
