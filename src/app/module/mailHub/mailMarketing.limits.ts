import { DelayedError, type Job } from "bullmq";

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const MINUTE_IN_MILLISECONDS = 60 * 1000;
export const MAX_CAMPAIGN_RECIPIENT_ATTEMPTS = 4;
export const CAMPAIGN_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
export const CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS = 30 * 60_000;
export const CAMPAIGN_MAILBOX_AUTH_BREAKER_THRESHOLD = 5;

export interface CampaignSendLimits {
    dailySendLimit: number | null;
    submittedToday: number;
    ratePerMinute: number;
    submittedInLastMinute: number;
    oldestRecentSubmission: Date | null;
}

export function nextUtcDayStart(now: Date): Date {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export function getCampaignThrottleUntil(
    now: Date,
    limits: CampaignSendLimits,
): Date | null {
    let delayUntil: Date | null = null;
    if (limits.dailySendLimit !== null && limits.submittedToday >= limits.dailySendLimit) {
        delayUntil = nextUtcDayStart(now);
    }
    if (limits.submittedInLastMinute >= limits.ratePerMinute) {
        if (!limits.oldestRecentSubmission) {
            throw new Error("Campaign rate-limit timestamp is unavailable.");
        }
        const rateLimitUntil = new Date(
            limits.oldestRecentSubmission.getTime() + MINUTE_IN_MILLISECONDS,
        );
        if (!delayUntil || rateLimitUntil > delayUntil) delayUntil = rateLimitUntil;
    }
    if (delayUntil && delayUntil.getTime() <= now.getTime()) {
        return new Date(now.getTime() + 1_000);
    }
    return delayUntil;
}

export async function delayCampaignJobUntil(
    job: Pick<Job, "moveToDelayed" | "token">,
    until: Date,
): Promise<never> {
    await job.moveToDelayed(Math.max(until.getTime(), Date.now() + 1_000), job.token);
    throw new DelayedError();
}
