import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";

export interface CampaignWorkerPolicy {
    NODE_ENV: "development" | "test" | "production";
    CAMPAIGN_WORKER_MODE: "embedded" | "separate" | "off";
    MAILHUB_ALLOW_LOCAL_DEV?: boolean;
    MAIL_WORKER_ALLOWED_RECIPIENT_DOMAINS?: string;
    MAIL_WORKER_ALLOWED_RECIPIENTS?: string;
}

export interface CampaignRecipientAllowlist {
    domains: ReadonlySet<string>;
    recipients: ReadonlySet<string>;
}

export interface CampaignWorkerJobScope {
    organizationId: string;
    campaignIds: ReadonlySet<string>;
    recipientIds: ReadonlySet<string>;
}

const emailPattern = /^[^\s@,]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export const DEVELOPMENT_CAMPAIGN_RECIPIENTS = [
    "zajibatuba@gmail.com",
    "rebakpi@gmail.com",
    "sultanakpi1122@gmail.com",
] as const;
const developmentRecipientSet = new Set<string>(DEVELOPMENT_CAMPAIGN_RECIPIENTS);

export function isDevelopmentMailRecipientAllowed(email: string): boolean {
    return developmentRecipientSet.has(email.trim().toLowerCase());
}

function parseAllowlist(value: string | undefined, pattern: RegExp, name: string): Set<string> {
    if (!value) return new Set();
    const values = value.split(",").map((item) => item.trim().toLowerCase());
    if (values.some((item) => !item || !pattern.test(item))) {
        throw new AppError(status.SERVICE_UNAVAILABLE, `${name} contains an invalid entry.`);
    }
    return new Set(values);
}

export function getCampaignRecipientAllowlist(config: CampaignWorkerPolicy): CampaignRecipientAllowlist {
    if (config.NODE_ENV === "production") {
        return { domains: new Set(), recipients: new Set() };
    }

    const domains = parseAllowlist(
        config.MAIL_WORKER_ALLOWED_RECIPIENT_DOMAINS,
        domainPattern,
        "MAIL_WORKER_ALLOWED_RECIPIENT_DOMAINS",
    );
    const configuredRecipients = parseAllowlist(
        config.MAIL_WORKER_ALLOWED_RECIPIENTS,
        emailPattern,
        "MAIL_WORKER_ALLOWED_RECIPIENTS",
    );
    if (config.NODE_ENV === "development" && domains.size > 0) {
        throw new AppError(
            status.SERVICE_UNAVAILABLE,
            "Development campaign workers accept only the approved exact recipient addresses.",
        );
    }
    if (
        config.NODE_ENV === "development" &&
        [...configuredRecipients].some((email) => !developmentRecipientSet.has(email))
    ) {
        throw new AppError(
            status.SERVICE_UNAVAILABLE,
            "Development campaign workers accept only the approved exact recipient addresses.",
        );
    }
    const recipients = config.NODE_ENV === "development" && configuredRecipients.size === 0
        ? new Set<string>(DEVELOPMENT_CAMPAIGN_RECIPIENTS)
        : configuredRecipients;
    return { domains, recipients };
}

export function assertCampaignRecipientAllowlistConfigured(config: CampaignWorkerPolicy): void {
    const allowlist = getCampaignRecipientAllowlist(config);
    if (config.NODE_ENV !== "production" && allowlist.domains.size === 0 && allowlist.recipients.size === 0) {
        throw new AppError(
            status.SERVICE_UNAVAILABLE,
            "Non-production campaign workers require MAIL_WORKER_ALLOWED_RECIPIENT_DOMAINS or MAIL_WORKER_ALLOWED_RECIPIENTS.",
        );
    }
}

export function isCampaignRecipientAllowed(email: string, config: CampaignWorkerPolicy): boolean {
    const allowlist = getCampaignRecipientAllowlist(config);
    if (allowlist.domains.size === 0 && allowlist.recipients.size === 0) {
        return config.NODE_ENV === "production";
    }
    const normalizedEmail = email.trim().toLowerCase();
    const separator = normalizedEmail.lastIndexOf("@");
    if (separator <= 0 || separator === normalizedEmail.length - 1) return false;
    return allowlist.recipients.has(normalizedEmail) ||
        allowlist.domains.has(normalizedEmail.slice(separator + 1));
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
    assertCampaignRecipientAllowlistConfigured(config);
}

export function safeCampaignWorkerStartupMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : "";
    const safeMessages = new Set([
        "MAILHUB_ALLOW_LOCAL_DEV must not be enabled in production.",
        "Development campaign worker requires MAILHUB_ALLOW_LOCAL_DEV=true.",
        "Campaign worker process requires CAMPAIGN_WORKER_MODE=embedded.",
        "Campaign worker process requires CAMPAIGN_WORKER_MODE=separate.",
        "Development campaign workers accept only the approved exact recipient addresses.",
        "Non-production campaign workers require MAIL_WORKER_ALLOWED_RECIPIENT_DOMAINS or MAIL_WORKER_ALLOWED_RECIPIENTS.",
        "MAIL_WORKER_ALLOWED_RECIPIENT_DOMAINS contains an invalid entry.",
        "MAIL_WORKER_ALLOWED_RECIPIENTS contains an invalid entry.",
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
