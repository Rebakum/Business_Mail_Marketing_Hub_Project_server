import { envVars } from "@/app/config/env";
import { prisma } from "@/app/lib/prisma";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { recordCampaignDeliveryEvent, type CampaignDeliveryEventInput } from "./campaignDeliveryEvents.service";
import { MailboxImapService } from "./mailbox.imap.service";
import {
    bounceEventFingerprint,
    deliveryEventFingerprint,
    isDeliveryStatusReport,
    parseBounceDsn,
    sanitizeBounceDiagnostic,
} from "./bounceTracking";

const DSN_SCAN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DSN_SCAN_LIMIT = 200;

export interface CampaignDsnMailbox {
    organizationId: string;
    mailboxId: string;
}

export interface CampaignDsnMessage {
    source: Buffer;
    receivedAt: Date | null;
}

export interface CampaignDsnCandidate {
    organizationId: string;
    mailboxId: string;
    campaignId: string;
    recipientId: string;
    email: string;
    providerMessageId: string | null;
}

export interface CampaignDsnRecordResult {
    recorded: boolean;
    alreadyRecorded: boolean;
}

interface CampaignDsnPollSummary {
    scanned: number;
    dsn: number;
    matched: number;
    alreadyRecorded: number;
    unmatched: number;
}

export interface CampaignDsnIngestionDependencies {
    enabled: boolean;
    intervalMs: number;
    listSendingMailboxes: () => Promise<CampaignDsnMailbox[]>;
    scanInbox: (
        organizationId: string,
        mailboxId: string,
        since: Date,
        limit: number,
    ) => Promise<CampaignDsnMessage[]>;
    findCandidates: (
        organizationId: string,
        mailboxId: string,
        providerMessageId: string,
        finalRecipient: string,
    ) => Promise<CampaignDsnCandidate[]>;
    findDeliveredCandidates: (
        organizationId: string,
        mailboxId: string,
        providerMessageId: string,
        finalRecipient: string,
    ) => Promise<CampaignDsnCandidate[]>;
    recordEvent: (
        mailbox: CampaignDsnMailbox,
        candidate: CampaignDsnCandidate,
        event: CampaignDeliveryEventInput,
    ) => Promise<CampaignDsnRecordResult>;
    now?: () => Date;
    log?: (
        level: "info" | "warn" | "error",
        message: string,
        context: Record<string, string>,
    ) => void;
}

export function campaignDsnMailboxWhere(now: Date): Prisma.CampaignWhereInput {
    const recentSince = new Date(now.getTime() - DSN_SCAN_WINDOW_MS);
    return {
        mailboxId: { not: null },
        OR: [
            { status: { in: ["SCHEDULED", "QUEUED", "RUNNING"] } },
            { status: "COMPLETED", completedAt: { gte: recentSince } },
            { recipients: { some: { sentAt: { gte: recentSince } } } },
        ],
    };
}

function safeErrorType(error: unknown): string {
    if (!(error instanceof Error)) return "UnknownError";
    return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : "Error";
}

function getBounceClass(recipient: ReturnType<typeof parseBounceDsn>["recipients"][number]): "HARD" | "SOFT" | null {
    if (/^5\.\d+\.\d+$/.test(recipient.status ?? "")) return "HARD";
    if (/^4\.\d+\.\d+$/.test(recipient.status ?? "")) return "SOFT";
    if (recipient.bounceType === "HARD_BOUNCE") return "HARD";
    if (recipient.bounceType === "SOFT_BOUNCE") return "SOFT";
    return null;
}

export function createCampaignDsnIngestionService(
    dependencies: CampaignDsnIngestionDependencies,
) {
    let activeRun: Promise<void> | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    const now = dependencies.now ?? (() => new Date());
    const log = dependencies.log ?? ((level, message, context) => {
        if (level === "error") console.error(message, context);
        else if (level === "warn") console.warn(message, context);
        else console.info(message, context);
    });

    function warnUnmatched(
        mailbox: CampaignDsnMailbox,
        reason: string,
        summary: CampaignDsnPollSummary,
    ): void {
        summary.unmatched += 1;
        log("warn", "Campaign DSN was not associated with a recipient.", {
            organizationId: mailbox.organizationId,
            mailboxId: mailbox.mailboxId,
            reason,
        });
    }

    async function processMessage(
        mailbox: CampaignDsnMailbox,
        message: CampaignDsnMessage,
        summary: CampaignDsnPollSummary,
    ): Promise<void> {
        summary.scanned += 1;
        if (!isDeliveryStatusReport(message.source)) return;
        summary.dsn += 1;
        const dsn = parseBounceDsn(message.source);
        if (!dsn.valid) {
            warnUnmatched(mailbox, "unsupported_dsn", summary);
            return;
        }
        const originalMessageId = dsn.returnedMessageId;
        if (!originalMessageId) {
            warnUnmatched(mailbox, "missing_returned_message_id", summary);
            return;
        }

        for (const recipient of dsn.recipients) {
            const finalRecipient = recipient.finalRecipient?.toLowerCase();
            const action = recipient.action?.trim().toLowerCase();
            if (!finalRecipient) {
                warnUnmatched(mailbox, "missing_or_unsupported_final_recipient", summary);
                continue;
            }
            const isDelivered = action === "delivered";
            const isDelayed = action === "delayed";
            if (!isDelivered && action !== "failed" && !isDelayed) {
                warnUnmatched(mailbox, "missing_or_unsupported_final_recipient", summary);
                continue;
            }
            if (isDelivered && !/^2\.\d+\.\d+$/.test(recipient.status?.trim() ?? "")) {
                warnUnmatched(mailbox, "unsupported_delivery_status", summary);
                continue;
            }

            const candidates = await (isDelivered
                ? dependencies.findDeliveredCandidates
                : dependencies.findCandidates)(
                mailbox.organizationId,
                mailbox.mailboxId,
                originalMessageId,
                finalRecipient,
            );
            const matches = candidates.filter((candidate) =>
                candidate.providerMessageId === originalMessageId &&
                candidate.organizationId === mailbox.organizationId &&
                candidate.mailboxId === mailbox.mailboxId &&
                candidate.email.trim().toLowerCase() === finalRecipient);
            if (matches.length !== 1) {
                warnUnmatched(mailbox, matches.length > 1 ? "ambiguous_match" : "no_match", summary);
                continue;
            }

            const candidate = matches[0];
            const bounceClass = isDelivered ? null : getBounceClass(recipient);
            if (!isDelivered && !bounceClass) {
                warnUnmatched(mailbox, "unsupported_bounce_status", summary);
                continue;
            }

            const event: CampaignDeliveryEventInput = isDelivered
                ? {
                    source: "DSN",
                    type: "DSN_REPORTED_DELIVERED",
                    sourceVerified: false,
                    correlationVerified: true,
                    originAuthenticated: false,
                    dedupeKey: deliveryEventFingerprint(dsn, recipient),
                    messageId: originalMessageId,
                    providerMessageId: originalMessageId,
                    enhancedStatus: recipient.enhancedStatus,
                    occurredAt: message.receivedAt,
                }
                : isDelayed
                ? {
                    source: "DSN",
                    type: "DELAYED",
                    sourceVerified: false,
                    correlationVerified: true,
                    originAuthenticated: false,
                    dedupeKey: bounceEventFingerprint(dsn, recipient),
                    messageId: originalMessageId,
                    providerMessageId: originalMessageId,
                    smtpCode: recipient.smtpCode === null ? null : String(recipient.smtpCode),
                    enhancedStatus: recipient.enhancedStatus,
                    retryable: true,
                    diagnosticMessage: sanitizeBounceDiagnostic(recipient.diagnosticCode),
                    occurredAt: message.receivedAt,
                }
                : {
                    source: "DSN",
                    type: "BOUNCED",
                    sourceVerified: true,
                    dedupeKey: bounceEventFingerprint(dsn, recipient),
                    messageId: originalMessageId,
                    providerMessageId: originalMessageId,
                    smtpCode: recipient.smtpCode === null ? null : String(recipient.smtpCode),
                    enhancedStatus: recipient.enhancedStatus,
                    bounceClass,
                    retryable: bounceClass === "SOFT",
                    diagnosticMessage: sanitizeBounceDiagnostic(recipient.diagnosticCode),
                    occurredAt: message.receivedAt ?? dsn.reportingTimestamp ?? now(),
                };
            summary.matched += 1;
            const result = await dependencies.recordEvent(mailbox, candidate, event);
            if (result.alreadyRecorded) {
                summary.alreadyRecorded += 1;
            } else if (!result.recorded) {
                warnUnmatched(mailbox, "recipient_changed_before_record", summary);
            }
        }
    }

    async function runPoll(): Promise<void> {
        const summary: CampaignDsnPollSummary = {
            scanned: 0,
            dsn: 0,
            matched: 0,
            alreadyRecorded: 0,
            unmatched: 0,
        };
        try {
            let mailboxes: CampaignDsnMailbox[];
            try {
                mailboxes = await dependencies.listSendingMailboxes();
            } catch (error) {
                log("error", "Campaign DSN mailbox list failed.", { errorType: safeErrorType(error) });
                return;
            }

            const uniqueMailboxes = new Map<string, CampaignDsnMailbox>();
            for (const mailbox of mailboxes) {
                uniqueMailboxes.set(`${mailbox.organizationId}:${mailbox.mailboxId}`, mailbox);
            }
            for (const mailbox of uniqueMailboxes.values()) {
                try {
                    const messages = await dependencies.scanInbox(
                        mailbox.organizationId,
                        mailbox.mailboxId,
                        new Date(now().getTime() - DSN_SCAN_WINDOW_MS),
                        DSN_SCAN_LIMIT,
                    );
                    for (const message of messages.slice(0, DSN_SCAN_LIMIT)) {
                        await processMessage(mailbox, message, summary);
                    }
                } catch (error) {
                    log("error", "Campaign DSN mailbox scan failed.", {
                        organizationId: mailbox.organizationId,
                        mailboxId: mailbox.mailboxId,
                        errorType: safeErrorType(error),
                    });
                }
            }
        } finally {
            log("info", "Campaign DSN poll summary.", {
                scanned: String(summary.scanned),
                dsn: String(summary.dsn),
                matched: String(summary.matched),
                "already-recorded": String(summary.alreadyRecorded),
                unmatched: String(summary.unmatched),
            });
        }
    }

    function pollOnce(): Promise<void> {
        if (!dependencies.enabled) return Promise.resolve();
        if (activeRun) return activeRun;
        const run = runPoll();
        activeRun = run;
        void run.then(() => {
            if (activeRun === run) activeRun = null;
        });
        return run;
    }

    function start(): void {
        if (!dependencies.enabled || timer) return;
        void pollOnce();
        timer = setInterval(() => { void pollOnce(); }, dependencies.intervalMs);
    }

    async function stop(): Promise<void> {
        if (timer) clearInterval(timer);
        timer = null;
        await activeRun;
    }

    return { start, stop, pollOnce };
}

export const CampaignDsnIngestionService = createCampaignDsnIngestionService({
    enabled: envVars.MAILHUB_BOUNCE_POLLING_ENABLED,
    intervalMs: envVars.MAILHUB_BOUNCE_POLL_INTERVAL_MS,
    listSendingMailboxes: async () => {
        const campaigns = await prisma.campaign.findMany({
            where: campaignDsnMailboxWhere(new Date()),
            select: { organizationId: true, mailboxId: true },
        });
        return campaigns.flatMap((campaign) =>
            campaign.mailboxId
                ? [{ organizationId: campaign.organizationId, mailboxId: campaign.mailboxId }]
                : []);
    },
    scanInbox: (organizationId, mailboxId, since, limit) =>
        MailboxImapService.scanRecentDsnMessages(organizationId, mailboxId, since, limit),
    findCandidates: async (organizationId, mailboxId, providerMessageId, finalRecipient) => {
        const recipients = await prisma.campaignRecipient.findMany({
            where: {
                providerMessageId,
                campaign: { organizationId, mailboxId },
                contact: { email: { equals: finalRecipient, mode: "insensitive" } },
            },
            take: 2,
            select: {
                id: true,
                campaignId: true,
                providerMessageId: true,
                campaign: { select: { organizationId: true, mailboxId: true } },
                contact: { select: { email: true } },
            },
        });
        return recipients.flatMap((recipient) =>
            recipient.campaign.mailboxId
                ? [{
                    organizationId: recipient.campaign.organizationId,
                    mailboxId: recipient.campaign.mailboxId,
                    campaignId: recipient.campaignId,
                    recipientId: recipient.id,
                    email: recipient.contact.email,
                    providerMessageId: recipient.providerMessageId,
                }]
                : []);
    },
    findDeliveredCandidates: async (organizationId, mailboxId, providerMessageId, finalRecipient) => {
        const [acceptedEvents, unresolvedAttempts] = await Promise.all([
            prisma.campaignDeliveryEvent.findMany({
                where: {
                    organizationId,
                    source: "SMTP",
                    sourceVerified: true,
                    type: "SMTP_ACCEPTED",
                    OR: [{ messageId: providerMessageId }, { providerMessageId }],
                    campaign: { organizationId, mailboxId },
                    recipient: {
                        contact: { email: { equals: finalRecipient, mode: "insensitive" } },
                    },
                },
                take: 2,
                select: {
                    campaignId: true,
                    recipientId: true,
                    campaign: { select: { organizationId: true, mailboxId: true } },
                    recipient: { select: { contact: { select: { email: true } } } },
                },
            }),
            prisma.campaignDeliveryAttempt.findMany({
                where: {
                    providerMessage: providerMessageId,
                    status: { in: ["SUBMITTING", "UNKNOWN"] },
                    recipient: {
                        campaign: { organizationId, mailboxId },
                        contact: { email: { equals: finalRecipient, mode: "insensitive" } },
                    },
                },
                take: 2,
                select: {
                    recipientId: true,
                    recipient: {
                        select: {
                            campaignId: true,
                            campaign: { select: { organizationId: true, mailboxId: true } },
                            contact: { select: { email: true } },
                        },
                    },
                },
            }),
        ]);
        const candidates = [
            ...acceptedEvents.flatMap((event) => event.campaign.mailboxId ? [{
                organizationId: event.campaign.organizationId,
                mailboxId: event.campaign.mailboxId,
                campaignId: event.campaignId,
                recipientId: event.recipientId,
                email: event.recipient.contact.email,
                providerMessageId,
            }] : []),
            ...unresolvedAttempts.flatMap((attempt) => attempt.recipient.campaign.mailboxId ? [{
                organizationId: attempt.recipient.campaign.organizationId,
                mailboxId: attempt.recipient.campaign.mailboxId,
                campaignId: attempt.recipient.campaignId,
                recipientId: attempt.recipientId,
                email: attempt.recipient.contact.email,
                providerMessageId,
            }] : []),
        ];
        return candidates;
    },
    recordEvent: (mailbox, candidate, event) =>
        prisma.$transaction(async (transaction) => {
            const positiveDeliveryEvent =
                event.type === "DELIVERED" || event.type === "DSN_REPORTED_DELIVERED";
            const correlatedPositiveDsn =
                event.type === "DSN_REPORTED_DELIVERED" &&
                event.source === "DSN" &&
                event.correlationVerified === true;
            const verifiedRecipient = await transaction.campaignRecipient.findMany({
                where: {
                    id: candidate.recipientId,
                    campaignId: candidate.campaignId,
                    ...(positiveDeliveryEvent
                        ? {}
                        : { providerMessageId: event.providerMessageId }),
                    campaign: {
                        organizationId: mailbox.organizationId,
                        mailboxId: mailbox.mailboxId,
                    },
                    contact: { email: { equals: candidate.email, mode: "insensitive" } },
                },
                take: 2,
                select: { id: true },
            });
            if (verifiedRecipient.length !== 1) {
                return { recorded: false, projected: false, alreadyRecorded: false };
            }
            if (positiveDeliveryEvent) {
                const [acceptedEvents, unresolvedAttempts] = await Promise.all([
                    transaction.campaignDeliveryEvent.findMany({
                        where: {
                            organizationId: mailbox.organizationId,
                            campaignId: candidate.campaignId,
                            recipientId: candidate.recipientId,
                            source: "SMTP",
                            sourceVerified: true,
                            type: "SMTP_ACCEPTED",
                            OR: [
                                { messageId: event.messageId },
                                { providerMessageId: event.providerMessageId },
                            ],
                        },
                        take: 2,
                        select: { id: true },
                    }),
                    correlatedPositiveDsn
                        ? transaction.campaignDeliveryAttempt.findMany({
                            where: {
                                recipientId: candidate.recipientId,
                                campaignId: candidate.campaignId,
                                providerMessage: event.providerMessageId,
                                status: { in: ["SUBMITTING", "UNKNOWN"] },
                            },
                            take: 2,
                            select: { id: true },
                        })
                        : Promise.resolve([]),
                ]);
                const evidenceIsUnique = acceptedEvents.length + unresolvedAttempts.length === 1;
                if (!evidenceIsUnique) {
                    return { recorded: false, projected: false, alreadyRecorded: false };
                }
            }
            const result = await recordCampaignDeliveryEvent(transaction, {
                organizationId: mailbox.organizationId,
                sourceKey: `dsn:${mailbox.mailboxId}`,
                campaignId: candidate.campaignId,
                recipientId: candidate.recipientId,
            }, event);
            return { ...result, alreadyRecorded: !result.recorded };
        }),
});
