import { NextFunction, Request, Response } from "express";

interface RateLimitEntry {
    count: number;
    resetAt: number;
}

interface CampaignTestRateLimitOptions {
    max: number;
    windowMs: number;
    now?: () => number;
}

const MAX_TRACKED_ADMINS = 10_000;

export function createCampaignTestRateLimiter({
    max,
    windowMs,
    now = Date.now,
}: CampaignTestRateLimitOptions) {
    const admins = new Map<string, RateLimitEntry>();
    let requestsSinceCleanup = 0;

    return (req: Request, res: Response, next: NextFunction): void => {
        const adminId = req.user?.userId;
        if (!adminId) {
            res.status(401).json({
                success: false,
                error: { code: "UNAUTHORIZED", message: "Authentication is required." },
            });
            return;
        }

        const currentTime = now();
        let entry = admins.get(adminId);
        if (!entry || entry.resetAt <= currentTime) {
            if (!entry && admins.size >= MAX_TRACKED_ADMINS) {
                for (const [id, tracked] of admins) {
                    if (tracked.resetAt <= currentTime) admins.delete(id);
                }
                if (admins.size >= MAX_TRACKED_ADMINS) {
                    res.setHeader("Retry-After", String(Math.ceil(windowMs / 1000)));
                    res.status(503).json({
                        success: false,
                        error: {
                            code: "RATE_LIMIT_UNAVAILABLE",
                            message: "Campaign test email service is temporarily unavailable.",
                        },
                    });
                    return;
                }
            }
            entry = { count: 0, resetAt: currentTime + windowMs };
            admins.set(adminId, entry);
        }

        if (entry.count >= max) {
            const retryAfter = Math.max(1, Math.ceil((entry.resetAt - currentTime) / 1000));
            res.setHeader("Retry-After", String(retryAfter));
            res.setHeader("RateLimit-Limit", String(max));
            res.setHeader("RateLimit-Remaining", "0");
            res.setHeader("RateLimit-Reset", String(retryAfter));
            res.status(429).json({
                success: false,
                error: {
                    code: "RATE_LIMITED",
                    message: "Too many campaign test emails. Please try again later.",
                },
            });
            return;
        }

        entry.count += 1;
        res.setHeader("RateLimit-Limit", String(max));
        res.setHeader("RateLimit-Remaining", String(max - entry.count));
        res.setHeader("RateLimit-Reset", String(Math.max(1, Math.ceil((entry.resetAt - currentTime) / 1000))));
        requestsSinceCleanup += 1;
        if (requestsSinceCleanup >= 256) {
            for (const [id, tracked] of admins) {
                if (tracked.resetAt <= currentTime) admins.delete(id);
            }
            requestsSinceCleanup = 0;
        }
        next();
    };
}

export const campaignTestRateLimit = createCampaignTestRateLimiter({
    max: 5,
    windowMs: 10 * 60 * 1000,
});
