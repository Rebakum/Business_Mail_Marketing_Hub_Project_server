import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";

export interface CampaignWorkerPolicy {
    NODE_ENV: "development" | "test" | "production";
    CAMPAIGN_WORKER_MODE: "embedded" | "separate" | "off";
    MAILHUB_ALLOW_LOCAL_DEV?: boolean;
}

export interface CampaignWorkerJobScope {
    organizationId: string;
    campaignIds: ReadonlySet<string>;
    recipientIds: ReadonlySet<string>;
}

export function isCampaignWorkerJobAllowed(
    scope: CampaignWorkerJobScope,
    organizationId: string,
    campaignId: string,
    recipientId: string | null,
): boolean {
    return scope.organizationId === organizationId &&
        scope.campaignIds.has(campaignId) &&
        (recipientId === null || scope.recipientIds.has(recipientId));
}

export function campaignSendDisposition(campaignStatus: string): "send" | "wait" | "stop" {
    if (campaignStatus === "RUNNING") return "send";
    if (["PAUSED", "QUEUED", "SCHEDULED"].includes(campaignStatus)) return "wait";
    return "stop";
}

export function assertCampaignWorkerAllowed(
    config: CampaignWorkerPolicy,
    processMode: "embedded" | "separate",
): void {
    if (config.CAMPAIGN_WORKER_MODE !== processMode) {
        throw new AppError(
            status.SERVICE_UNAVAILABLE,
            `Campaign worker process requires CAMPAIGN_WORKER_MODE=${processMode}.`,
        );
    }
    if (config.NODE_ENV === "production" && config.MAILHUB_ALLOW_LOCAL_DEV === true) {
        throw new AppError(status.SERVICE_UNAVAILABLE, "MAILHUB_ALLOW_LOCAL_DEV must not be enabled in production.");
    }
    if (config.NODE_ENV === "development" && config.MAILHUB_ALLOW_LOCAL_DEV !== true) {
        throw new AppError(
            status.SERVICE_UNAVAILABLE,
            "Development campaign worker requires MAILHUB_ALLOW_LOCAL_DEV=true.",
        );
    }
}

export function safeCampaignWorkerStartupMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : "";
    const safeMessages = new Set([
        "MAILHUB_ALLOW_LOCAL_DEV must not be enabled in production.",
        "Development campaign worker requires MAILHUB_ALLOW_LOCAL_DEV=true.",
        "Campaign worker process requires CAMPAIGN_WORKER_MODE=embedded.",
        "Campaign worker process requires CAMPAIGN_WORKER_MODE=separate.",
        "Campaign unsubscribe encryption is not configured.",
        "Campaign queue is not configured.",
        "Campaign queue could not connect to Redis.",
        "Campaign worker limits are invalid.",
        "Mock campaign provider requires explicit staging-only enablement.",
        "Mock campaign provider accepts only synthetic .invalid recipients.",
        "Campaign unsubscribe page URL is not configured.",
        "Campaign unsubscribe page URL is invalid.",
        "Campaign unsubscribe API URL is not configured.",
        "Campaign unsubscribe API URL is invalid.",
    ]);
    return safeMessages.has(message) ? message : "Campaign delivery worker could not start.";
}

export function validateCampaignPublicOrigin(value: string | undefined, name: string, config: CampaignWorkerPolicy): string {
    let url: URL;
    try {
        if (!value) throw new Error();
        url = new URL(value);
    } catch {
        throw new AppError(status.SERVICE_UNAVAILABLE, `${name} is not configured.`);
    }
    const localHttpAllowed = config.NODE_ENV === "development" &&
        config.MAILHUB_ALLOW_LOCAL_DEV === true &&
        url.protocol === "http:" &&
        (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    if (
        (url.protocol !== "https:" && !localHttpAllowed) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
    ) {
        throw new AppError(status.SERVICE_UNAVAILABLE, `${name} is invalid.`);
    }
    return url.origin;
}
