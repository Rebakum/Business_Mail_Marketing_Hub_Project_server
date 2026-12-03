import { randomUUID } from "node:crypto";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import type { SendEmailInput } from "./mailbox.validation";

export interface CampaignEmailResult {
    messageId: string | null;
    acceptedCount: number;
    rejectedCount: number;
    acceptedRecipients: string[];
    rejectedRecipients: string[];
    outcome?: "accepted" | "rejected" | "unknown";
    providerResponseCode?: number | null;
    providerMessage?: string | null;
}

export interface CampaignEmailProvider {
    send(
        organizationId: string,
        mailboxId: string,
        input: SendEmailInput,
        options?: { saveToSent?: boolean; messageId?: string },
    ): Promise<CampaignEmailResult>;
}

export interface CampaignEmailProviderConfig {
    NODE_ENV: "development" | "test" | "production";
    MAILHUB_CAMPAIGN_EMAIL_PROVIDER?: "smtp" | "mock";
    MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED?: boolean;
    MAILHUB_DEPLOYMENT_ENV?: "staging" | "production";
}

const MOCK_FAILURE_DOMAIN = "@mock-fail.invalid";
const MOCK_TEMPORARY_FAILURE_DOMAIN = "@mock-temporary.invalid";
const MOCK_RATE_LIMIT_DOMAIN = "@mock-rate-limit.invalid";

export function assertCampaignEmailProviderAllowed(config: CampaignEmailProviderConfig): void {
    const provider = config.MAILHUB_CAMPAIGN_EMAIL_PROVIDER ?? "smtp";
    if (provider === "smtp") return;
    if (
        provider === "mock" &&
        config.NODE_ENV !== "production" &&
        config.MAILHUB_DEPLOYMENT_ENV === "staging" &&
        config.MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED === true
    ) return;
    throw new AppError(
        status.SERVICE_UNAVAILABLE,
        "Mock campaign provider requires explicit staging-only enablement.",
    );
}

export function createMockCampaignEmailProvider(): CampaignEmailProvider {
    return {
        async send(_organizationId, _mailboxId, input, options) {
            const recipients = input.to ?? [];
            if (recipients.length === 0 || recipients.some((email) =>
                !email.trim().toLowerCase().endsWith(".invalid"))) {
                throw new AppError(
                    status.SERVICE_UNAVAILABLE,
                    "Mock campaign provider accepts only synthetic .invalid recipients.",
                );
            }

            const normalizedRecipients = recipients.map((email) => email.trim().toLowerCase());
            if (normalizedRecipients.some((email) => email.endsWith(MOCK_TEMPORARY_FAILURE_DOMAIN))) {
                throw Object.assign(new Error("Simulated temporary SMTP connection timeout."), {
                    code: "ETIMEDOUT",
                });
            }
            if (normalizedRecipients.some((email) => email.endsWith(MOCK_RATE_LIMIT_DOMAIN))) {
                throw Object.assign(new Error("452 Simulated rate limit: too many messages."), {
                    responseCode: 452,
                    response: "452 Simulated rate limit: too many messages.",
                });
            }

            const rejectedRecipients = recipients.filter((email) =>
                email.trim().toLowerCase().endsWith(MOCK_FAILURE_DOMAIN));
            const rejectedSet = new Set(rejectedRecipients);
            const acceptedRecipients = recipients.filter((email) => !rejectedSet.has(email));
            return {
                messageId: options?.messageId ??
                    (acceptedRecipients.length > 0 ? `mock-${randomUUID()}@mailhub.invalid` : null),
                acceptedCount: acceptedRecipients.length,
                rejectedCount: rejectedRecipients.length,
                acceptedRecipients,
                rejectedRecipients,
                outcome: acceptedRecipients.length === recipients.length
                    ? "accepted"
                    : rejectedRecipients.length === recipients.length
                        ? "rejected"
                        : "unknown",
                providerResponseCode: rejectedRecipients.length > 0 ? 550 : null,
                providerMessage: rejectedRecipients.length > 0
                    ? "550 Simulated recipient rejection."
                    : null,
            };
        },
    };
}

export function createCampaignEmailProvider(
    config: CampaignEmailProviderConfig,
    smtpProvider: CampaignEmailProvider,
): CampaignEmailProvider {
    assertCampaignEmailProviderAllowed(config);
    return config.MAILHUB_CAMPAIGN_EMAIL_PROVIDER === "mock"
        ? createMockCampaignEmailProvider()
        : smtpProvider;
}
