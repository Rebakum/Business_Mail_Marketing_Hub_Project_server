import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import type {
    CampaignBounceClass,
    CampaignDeliveryEventSource,
    CampaignDeliveryEventType,
} from "../../../../prisma/generated/prisma/enums";
import { sanitizeBounceDiagnostic } from "./bounceTracking";

const HARD_BOUNCE_STATUSES = new Set(["5.1.1", "5.1.2", "5.1.3", "5.1.6", "5.2.1"]);
const ENHANCED_STATUS_PATTERN = /^[245]\.\d{1,3}\.\d{1,3}$/;
const SMTP_CODE_PATTERN = /^[245]\d{2}$/;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export interface CampaignDeliveryEventInput {
    source: CampaignDeliveryEventSource;
    type: CampaignDeliveryEventType;
    sourceVerified: boolean;
    correlationVerified?: boolean;
    originAuthenticated?: boolean;
    dedupeKey: string;
    providerEventId?: string | null;
    messageId?: string | null;
    providerMessageId?: string | null;
    smtpCode?: string | null;
    enhancedStatus?: string | null;
    bounceClass?: CampaignBounceClass | null;
    retryable?: boolean | null;
    diagnosticMessage?: string | null;
    occurredAt?: Date | null;
}

export interface CampaignDeliveryTrustedScope {
    organizationId: string;
    sourceKey: string;
    campaignId?: string;
    recipientId?: string;
}

interface NormalizedCampaignDeliveryEvent extends CampaignDeliveryEventInput {
    correlationVerified: boolean;
    originAuthenticated: boolean;
    sourceKey: string;
    dedupeKey: string;
    providerEventId: string | null;
    messageId: string | null;
    providerMessageId: string | null;
    smtpCode: string | null;
    enhancedStatus: string | null;
    bounceClass: CampaignBounceClass | null;
    retryable: boolean | null;
    diagnosticCode: string | null;
    occurredAt: Date | null;
    diagnosticMessage: string | null;
}

const EVENT_SOURCES = new Set(["SMTP", "WEBHOOK", "DSN", "IMAP", "PROVIDER_API"]);
const EVENT_TYPES = new Set([
    "SMTP_ACCEPTED",
    "DELIVERED",
    "DSN_REPORTED_DELIVERED",
    "PROVIDER_VERIFIED_DELIVERED",
    "DELAYED",
    "BOUNCED",
    "FAILED",
    "UNKNOWN",
]);
const BOUNCE_CLASSES = new Set(["HARD", "SOFT", "UNKNOWN"]);

function hash(value: string): string {
    return createHash("sha256").update(value).digest("hex");
}

function optionalIdentifier(value: string | null | undefined, field: string): string | null {
    if (value == null) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 512 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        throw new Error(`Campaign delivery ${field} is invalid.`);
    }
    return trimmed;
}

function normalizedCode(value: string | null | undefined, pattern: RegExp): string | null {
    if (value == null) return null;
    const normalized = value.trim().toUpperCase();
    return pattern.test(normalized) ? normalized : null;
}

export function classifyCampaignBounce(input: {
    smtpCode?: string | null;
    enhancedStatus?: string | null;
}): CampaignBounceClass {
    const enhancedStatus = normalizedCode(input.enhancedStatus, ENHANCED_STATUS_PATTERN);
    if (enhancedStatus && HARD_BOUNCE_STATUSES.has(enhancedStatus)) return "HARD";
    if (enhancedStatus?.startsWith("4.")) return "SOFT";
    if (enhancedStatus === "5.2.2") return "SOFT";
    const smtpCode = normalizedCode(input.smtpCode, SMTP_CODE_PATTERN);
    if (smtpCode?.startsWith("4")) return "SOFT";
    return "UNKNOWN";
}

function safeDiagnosticMessage(
    type: CampaignDeliveryEventType,
    bounceClass: CampaignBounceClass | null,
): string | null {
    if (type === "BOUNCED") {
        if (bounceClass === "HARD") return "Permanent recipient rejection.";
        if (bounceClass === "SOFT") return "Temporary recipient delivery failure.";
        return "Bounce reason is unclassified.";
    }
    if (type === "FAILED") return "SMTP submission failed.";
    if (type === "DELIVERED") return "Delivery event recorded; origin authentication is not established.";
    if (type === "DSN_REPORTED_DELIVERED") {
        return "Delivery reported by DSN; report origin is not authenticated.";
    }
    if (type === "PROVIDER_VERIFIED_DELIVERED") {
        return "Delivery verified by an authenticated provider.";
    }
    if (type === "DELAYED") return "Delivery delayed according to DSN.";
    if (type === "SMTP_ACCEPTED") return "SMTP server accepted the message.";
    return null;
}

function normalizeEvent(
    scope: CampaignDeliveryTrustedScope,
    input: CampaignDeliveryEventInput,
    now: Date,
): NormalizedCampaignDeliveryEvent {
    if (
        !scope.organizationId ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(scope.sourceKey.trim())
    ) {
        throw new Error("Campaign delivery event scope is invalid.");
    }
    if (!EVENT_SOURCES.has(input.source) || !EVENT_TYPES.has(input.type)) {
        throw new Error("Campaign delivery event type is invalid.");
    }
    const correlationVerified = input.correlationVerified ?? false;
    const originAuthenticated = input.originAuthenticated ?? false;
    if (
        input.type === "DSN_REPORTED_DELIVERED" &&
        (
            input.source !== "DSN" ||
            input.sourceVerified ||
            !correlationVerified ||
            originAuthenticated
        )
    ) {
        throw new Error("DSN-reported delivery requires correlation evidence without origin authentication.");
    }
    if (
        input.type === "DELAYED" &&
        (input.source !== "DSN" || !correlationVerified || originAuthenticated)
    ) {
        throw new Error("Delayed delivery events require correlated DSN evidence.");
    }
    if (input.type === "PROVIDER_VERIFIED_DELIVERED" || input.source === "PROVIDER_API") {
        throw new Error("Provider-verified delivery is unsupported without an authenticated provider integration.");
    }
    if (originAuthenticated) {
        throw new Error("Origin authentication cannot be asserted without a supported authentication mechanism.");
    }
    const correlatedDsnEvent =
        (input.type === "DSN_REPORTED_DELIVERED" || input.type === "DELAYED") &&
        input.source === "DSN" &&
        correlationVerified;
    if (
        !input.sourceVerified &&
        input.type !== "UNKNOWN" &&
        input.type !== "BOUNCED" &&
        !correlatedDsnEvent
    ) {
        throw new Error("Unverified delivery sources may only report UNKNOWN or BOUNCED events.");
    }
    if (input.bounceClass != null && !BOUNCE_CLASSES.has(input.bounceClass)) {
        throw new Error("Campaign bounce classification is invalid.");
    }
    if (!input.dedupeKey.trim() || input.dedupeKey.length > 512) {
        throw new Error("Campaign delivery event idempotency key is invalid.");
    }

    const occurredAt = input.occurredAt ?? null;
    if (occurredAt && (
        !Number.isFinite(occurredAt.getTime()) ||
        occurredAt.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS
    )) {
        throw new Error("Campaign delivery event timestamp is invalid.");
    }

    const smtpCode = normalizedCode(input.smtpCode, SMTP_CODE_PATTERN);
    const enhancedStatus = normalizedCode(input.enhancedStatus, ENHANCED_STATUS_PATTERN);
    const bounceClass = input.type === "BOUNCED"
        ? input.bounceClass ?? classifyCampaignBounce({ smtpCode, enhancedStatus })
        : null;
    const retryable = input.type === "BOUNCED"
        ? bounceClass === "SOFT" ? true : bounceClass === "HARD" ? false : null
        : input.retryable ?? null;
    const providerEventId = optionalIdentifier(input.providerEventId, "provider event ID");
    const messageId = optionalIdentifier(input.messageId, "message ID");
    const providerMessageId = optionalIdentifier(input.providerMessageId, "provider message ID");

    return {
        ...input,
        correlationVerified,
        originAuthenticated,
        sourceKey: scope.sourceKey.trim(),
        dedupeKey: hash(providerEventId ?? input.dedupeKey),
        providerEventId,
        messageId,
        providerMessageId,
        smtpCode,
        enhancedStatus,
        bounceClass,
        retryable,
        diagnosticCode: enhancedStatus ?? smtpCode,
        occurredAt,
        diagnosticMessage: input.diagnosticMessage === undefined
            ? safeDiagnosticMessage(input.type, bounceClass)
            : sanitizeBounceDiagnostic(input.diagnosticMessage),
    };
}

export function campaignDeliveryEventSummary(input: {
    type: CampaignDeliveryEventType;
    sourceVerified: boolean;
    correlationVerified?: boolean;
    originAuthenticated?: boolean;
    bounceClass: CampaignBounceClass | null;
}): string {
    if (input.type === "PROVIDER_VERIFIED_DELIVERED") {
        return input.originAuthenticated === true
            ? safeDiagnosticMessage(input.type, input.bounceClass)!
            : "Provider delivery authentication is unavailable.";
    }
    if (
        input.type === "DSN_REPORTED_DELIVERED" &&
        input.correlationVerified === true &&
        input.originAuthenticated !== true
    ) return safeDiagnosticMessage(input.type, input.bounceClass)!;
    if (input.type === "DELAYED" && input.correlationVerified === true) {
        return safeDiagnosticMessage(input.type, input.bounceClass)!;
    }
    if (!input.sourceVerified) return "Unverified delivery event; status was not changed.";
    return safeDiagnosticMessage(input.type, input.bounceClass) ?? "Delivery status is unknown.";
}

export function shouldProjectCampaignDeliveryEvent(input: {
    type: CampaignDeliveryEventType;
    source?: CampaignDeliveryEventSource;
    sourceVerified: boolean;
    correlationVerified?: boolean;
    originAuthenticated?: boolean;
    retryable: boolean | null;
    occurredAt: Date | null;
    currentStatusAt: Date | null;
}): boolean {
    if (input.type === "UNKNOWN" || !input.occurredAt) return false;
    if (input.type === "PROVIDER_VERIFIED_DELIVERED") return false;
    const correlatedDsnEvidence =
        input.source === "DSN" &&
        input.correlationVerified === true &&
        input.originAuthenticated !== true;
    if (
        input.type === "DSN_REPORTED_DELIVERED" &&
        !correlatedDsnEvidence
    ) return false;
    if (input.type === "DELAYED" && !correlatedDsnEvidence) return false;
    if (
        input.type !== "DSN_REPORTED_DELIVERED" &&
        input.type !== "DELAYED" &&
        !input.sourceVerified
    ) return false;
    if (input.type === "BOUNCED" && input.retryable === true) return false;
    if (input.type === "FAILED" && input.retryable === true) return false;
    return input.currentStatusAt === null ||
        input.occurredAt.getTime() > input.currentStatusAt.getTime();
}

async function findRecipient(
    transaction: Prisma.TransactionClient,
    scope: CampaignDeliveryTrustedScope,
    event: NormalizedCampaignDeliveryEvent,
) {
    if (scope.recipientId) {
        return transaction.campaignRecipient.findFirst({
            where: {
                id: scope.recipientId,
                ...(scope.campaignId ? { campaignId: scope.campaignId } : {}),
                campaign: { organizationId: scope.organizationId },
            },
            select: {
                id: true,
                campaignId: true,
                deliveryStatusAt: true,
                providerMessageId: true,
                contact: { select: { id: true, email: true, status: true } },
            },
        });
    }

    const messageId = event.messageId ?? event.providerMessageId;
    if (!messageId) return null;
    const acceptedMessages = await transaction.campaignDeliveryEvent.findMany({
        where: {
            organizationId: scope.organizationId,
            ...(scope.campaignId ? { campaignId: scope.campaignId } : {}),
            source: "SMTP",
            sourceVerified: true,
            type: "SMTP_ACCEPTED",
            OR: [{ messageId }, { providerMessageId: messageId }],
        },
        take: 2,
        select: { recipientId: true, campaignId: true },
    });
    if (acceptedMessages.length > 1) return null;
    if (acceptedMessages.length === 1) {
        return transaction.campaignRecipient.findFirst({
            where: {
                id: acceptedMessages[0].recipientId,
                campaignId: acceptedMessages[0].campaignId,
                ...(scope.campaignId ? { campaignId: scope.campaignId } : {}),
                campaign: { organizationId: scope.organizationId },
            },
            select: {
                id: true,
                campaignId: true,
                deliveryStatusAt: true,
                providerMessageId: true,
                contact: { select: { id: true, email: true, status: true } },
            },
        });
    }

    const matches = await transaction.campaignRecipient.findMany({
        where: {
            providerMessageId: messageId,
            ...(scope.campaignId ? { campaignId: scope.campaignId } : {}),
            campaign: { organizationId: scope.organizationId },
        },
        take: 2,
        select: {
            id: true,
            campaignId: true,
            deliveryStatusAt: true,
            providerMessageId: true,
            contact: { select: { id: true, email: true, status: true } },
        },
    });
    return matches.length === 1 ? matches[0] : null;
}

export async function recordCampaignDeliveryEvent(
    transaction: Prisma.TransactionClient,
    scope: CampaignDeliveryTrustedScope,
    input: CampaignDeliveryEventInput,
    now = new Date(),
): Promise<{ recorded: boolean; projected: boolean }> {
    const event = normalizeEvent(scope, input, now);
    const recipient = await findRecipient(transaction, scope, event);
    if (!recipient) return { recorded: false, projected: false };

    const inserted = await transaction.campaignDeliveryEvent.createMany({
        data: [{
            id: randomUUID(),
            organizationId: scope.organizationId,
            campaignId: recipient.campaignId,
            recipientId: recipient.id,
            source: event.source,
            sourceKey: event.sourceKey,
            dedupeKey: event.dedupeKey,
            type: event.type,
            sourceVerified: event.sourceVerified,
            correlationVerified: event.correlationVerified,
            originAuthenticated: event.originAuthenticated,
            providerEventId: event.providerEventId,
            messageId: event.messageId,
            providerMessageId: event.providerMessageId,
            smtpCode: event.smtpCode,
            enhancedStatus: event.enhancedStatus,
            bounceClass: event.bounceClass,
            retryable: event.retryable,
            diagnosticCode: event.diagnosticCode,
            diagnosticMessage: event.diagnosticMessage,
            occurredAt: event.occurredAt,
        }],
        skipDuplicates: true,
    });
    if (inserted.count === 0) return { recorded: false, projected: false };

    if (!shouldProjectCampaignDeliveryEvent({
        type: event.type,
        source: event.source,
        sourceVerified: event.sourceVerified,
        correlationVerified: event.correlationVerified,
        originAuthenticated: event.originAuthenticated,
        retryable: event.retryable,
        occurredAt: event.occurredAt,
        currentStatusAt: recipient.deliveryStatusAt,
    })) {
        return { recorded: true, projected: false };
    }

    const projection = await transaction.campaignRecipient.updateMany({
        where: {
            id: recipient.id,
            campaignId: recipient.campaignId,
            campaign: { organizationId: scope.organizationId },
            OR: [
                { deliveryStatusAt: null },
                { deliveryStatusAt: { lt: event.occurredAt! } },
            ],
        },
        data: {
            deliveryStatus: event.type,
            deliveryStatusAt: event.occurredAt,
        },
    });
    if (projection.count === 0) return { recorded: true, projected: false };

    if (
        event.type === "BOUNCED" &&
        event.sourceVerified &&
        event.bounceClass === "HARD"
    ) {
        const suppression = await transaction.suppression.upsert({
            where: {
                organizationId_email: {
                    organizationId: scope.organizationId,
                    email: recipient.contact.email,
                },
            },
            create: {
                organizationId: scope.organizationId,
                contactId: recipient.contact.id,
                email: recipient.contact.email,
                reason: "BOUNCE",
                source: "campaign_delivery_event",
            },
            update: {},
            select: { reason: true },
        });
        if (suppression.reason === "BOUNCE" && recipient.contact.status === "ACTIVE") {
            await transaction.contact.updateMany({
                where: {
                    id: recipient.contact.id,
                    organizationId: scope.organizationId,
                    status: "ACTIVE",
                },
                data: { status: "SUPPRESSED" },
            });
        }
    }

    return { recorded: true, projected: true };
}
