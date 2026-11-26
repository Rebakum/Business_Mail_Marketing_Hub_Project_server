import { NextFunction, Request, Response } from "express";

interface RateLimitEntry {
    count: number;
    resetAt: number;
}

interface CampaignTrackingRateLimitOptions {
    max: number;
    windowMs: number;
    now?: () => number;
}

const MAX_TRACKED_CLIENTS = 10_000;

export function createCampaignTrackingRateLimiter({
    max,
    windowMs,
    now = Date.now,
}: CampaignTrackingRateLimitOptions) {
    const clients = new Map<string, RateLimitEntry>();
    let requestsSinceCleanup = 0;

    return (req: Request, res: Response, next: NextFunction): void => {
        if (req.method === "HEAD") {
            next();
            return;
        }

        const currentTime = now();
        const clientIp = req.ip || req.socket.remoteAddress || "unknown";
        let entry = clients.get(clientIp);
        if (!entry || entry.resetAt <= currentTime) {
            if (!entry && clients.size >= MAX_TRACKED_CLIENTS) {
                for (const [ip, tracked] of clients) {
                    if (tracked.resetAt <= currentTime) clients.delete(ip);
                }
            }
            if (clients.size >= MAX_TRACKED_CLIENTS) {
                res.locals.campaignTrackingRateLimited = true;
                next();
                return;
            }
            entry = { count: 0, resetAt: currentTime + windowMs };
            clients.set(clientIp, entry);
        }

        if (entry.count >= max) {
            res.locals.campaignTrackingRateLimited = true;
            next();
            return;
        }

        entry.count += 1;
        requestsSinceCleanup += 1;
        if (requestsSinceCleanup >= 256) {
            for (const [ip, tracked] of clients) {
                if (tracked.resetAt <= currentTime) clients.delete(ip);
            }
            requestsSinceCleanup = 0;
        }
        next();
    };
}

export const campaignTrackingRateLimit = createCampaignTrackingRateLimiter({
    max: 120,
    windowMs: 60_000,
});
