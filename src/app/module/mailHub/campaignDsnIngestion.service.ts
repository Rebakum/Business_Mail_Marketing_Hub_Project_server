import { envVars } from "@/app/config/env";
import { prisma } from "@/app/lib/prisma";
import { recordCampaignDeliveryEvent, type CampaignDeliveryEventInput } from "./campaignDeliveryEvents.service";
import { MailboxImapService } from "./mailbox.imap.service";
import {
    bounceEventFingerprint,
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
    recordEvent: (
        mailbox: CampaignDsnMailbox,
        candidate: CampaignDsnCandidate,
        event: CampaignDeliveryEventInput,
    ) => Promise<unknown>;
    now?: () => Date;
    log?: (
        level: "warn" | "error",
        message: string,
        context: Record<string, string>,
    ) => void;
}

function safeErrorType(error: unknown): string {
    if (!(error instanceof Error)) return "UnknownError";
    return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : "Error";
}

export function createCampaignDsnIngestionService(
    dependencies: CampaignDsnIngestionDependencies,
) {
    let activeRun: Promise<void> | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    const now = dependencies.now ?? (() => new Date());
    const log = dependencies.log ?? ((level, message, context) => {
        if (level === "error") console.error(message, context);
        else console.warn(message, context);
    });

    function warnUnmatched(mailbox: CampaignDsnMailbox, reason: string): void {
        log("warn", "Campaign DSN was not associated with a recipient.", {
            organizationId: mailbox.organizationId,
            mailboxId: mailbox.mailboxId,
            reason,
        });
    }

    async function processMessage(mailbox: CampaignDsnMailbox, message: CampaignDsnMessage): Promise<void> {
        if (!isDeliveryStatusReport(message.source)) return;
        const dsn = parseBounceDsn(message.source);
        if (!dsn.valid) {
            warnUnmatched(mailbox, "unsupported_dsn");
            return;
        }
        const originalMessageId = dsn.returnedMessageId;
        if (!originalMessageId) {
            warnUnmatched(mailbox, "missing_returned_message_id");
            return;
        }

        for (const recipient of dsn.recipients) {
            const finalRecipient = recipient.finalRecipient?.toLowerCase();
            if (!finalRecipient || !["failed", "delayed"].includes(recipient.action?.toLowerCase() ?? "")) {
                warnUnmatched(mailbox, "missing_or_unsupported_final_recipient");
                continue;
            }
            if (recipient.bounceType === "UNKNOWN") continue;

            const candidates = await dependencies.findCandidates(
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
                warnUnmatched(mailbox, matches.length > 1 ? "ambiguous_match" : "no_match");
                continue;
            }

            const candidate = matches[0];
            const bounceClass = recipient.bounceType === "HARD_BOUNCE" ? "HARD" : "SOFT";
            const event: CampaignDeliveryEventInput = {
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
            await dependencies.recordEvent(mailbox, candidate, event);
        }
    }

    async function runPoll(): Promise<void> {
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
                    await processMessage(mailbox, message);
                }
            } catch (error) {
                log("error", "Campaign DSN mailbox scan failed.", {
                    organizationId: mailbox.organizationId,
                    mailboxId: mailbox.mailboxId,
                    errorType: safeErrorType(error),
                });
            }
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
            where: {
                status: { in: ["SCHEDULED", "QUEUED", "RUNNING"] },
                mailboxId: { not: null },
            },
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
    recordEvent: (mailbox, candidate, event) =>
        prisma.$transaction(async (transaction) => {
            const verifiedRecipient = await transaction.campaignRecipient.findMany({
                where: {
                    id: candidate.recipientId,
                    campaignId: candidate.campaignId,
                    providerMessageId: event.providerMessageId,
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
                return { recorded: false, projected: false };
            }
            return recordCampaignDeliveryEvent(transaction, {
                organizationId: mailbox.organizationId,
                sourceKey: `dsn:${mailbox.mailboxId}`,
                campaignId: candidate.campaignId,
                recipientId: candidate.recipientId,
            }, event);
        }),
});
