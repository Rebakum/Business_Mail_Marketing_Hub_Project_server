import { isIP } from "node:net";
import nodemailer, { type SendMailOptions } from "nodemailer";
import sanitizeHtml from "sanitize-html";
import status from "http-status";
import { z } from "zod";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { AppError } from "@/app/errorHelpers/AppError";
import { createMailboxCredentialCipher, type NullableMailboxCredentialEnvelope } from "@/app/lib/mailboxCredentials";
import {
    isPublicMailboxAddress,
    parseMailboxAllowedHosts,
    resolvePublicMailboxAddresses,
} from "@/app/lib/mailboxNetwork";
import { validateMailboxConnectionConfig, type MailboxConnectionConfig } from "@/app/lib/mailboxConfig";
import { prisma } from "@/app/lib/prisma";
import {
    decodeOutgoingAttachments,
    isAllowedAttachmentMimeType,
    MAX_ATTACHMENT_COUNT,
    MAX_ATTACHMENT_FILE_BYTES,
    MAX_ATTACHMENT_TOTAL_BYTES,
    sanitizeAttachmentFilename,
    validateOutgoingAttachments,
} from "./mailboxAttachment";
import { MailboxImapService } from "./mailbox.imap.service";
import type { SendEmailInput } from "./mailbox.validation";

const mailboxEmailSelect = {
    id: true,
    organizationId: true,
    email: true,
    connectionConfig: true,
    credentialCiphertext: true,
    credentialNonce: true,
    credentialAuthTag: true,
    credentialKeyVersion: true,
} satisfies Prisma.MailboxSelect;

type MailboxEmailRecord = Prisma.MailboxGetPayload<{ select: typeof mailboxEmailSelect }>;

interface MailboxRepository {
    find(organizationId: string, mailboxId: string): Promise<MailboxEmailRecord | null>;
}

export interface MailboxEmailEnvironment {
    MAILHUB_SMTP_ALLOWED_HOSTS?: string;
    MAILHUB_SMTP_CONNECTION_TIMEOUT?: string;
}

interface SmtpTransportOptions {
    host: string;
    port: number;
    secure: boolean;
    requireTLS: boolean;
    auth: { user: string; pass: string };
    tls: { servername?: string };
    connectionTimeout: number;
    greetingTimeout: number;
    socketTimeout: number;
    logger: false;
    debug: false;
}

interface SmtpClient {
    verify(): Promise<unknown>;
    sendMail(options: SendMailOptions): Promise<{
        messageId?: string;
        accepted?: unknown[];
        rejected?: unknown[];
    }>;
    close(): void;
}

interface MailComposeSource {
    subject: string;
    from: string;
    fromAddresses: string[];
    toAddresses: string[];
    ccAddresses: string[];
    replyToAddresses: string[];
    receivedAt: Date | null;
    text: string;
    html: string;
    messageId: string | null;
    references: string[];
    attachments: Array<{
        index: number;
        filename: string;
        contentType: string;
        size: number;
        contentId?: string | null;
        contentDisposition?: string;
    }>;
}

interface MailboxEmailDependencies {
    repository: MailboxRepository;
    getEnvironment: () => MailboxEmailEnvironment;
    resolveHost: (host: string) => Promise<string[]>;
    createTransport: (options: SmtpTransportOptions) => SmtpClient;
    decryptCredential: (
        envelope: NullableMailboxCredentialEnvelope,
        context?: { organizationId: string; mailboxId: string },
    ) => string;
    imap: {
        getMessage(
            organizationId: string,
            mailboxId: string,
            folder: string,
            uid: number,
        ): Promise<MailComposeSource>;
        getMessageAttachment(
            organizationId: string,
            mailboxId: string,
            folder: string,
            uid: number,
            attachmentIndex: number,
        ): Promise<{
            filename: string;
            content: Buffer;
            size: number;
            contentType?: string;
            contentId?: string | null;
            contentDisposition?: string;
        }>;
    };
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_MESSAGE_ID_LENGTH = 252;

function safeError(statusCode: number, message: string): AppError {
    return new AppError(statusCode, message);
}

function readTimeout(environment: MailboxEmailEnvironment): number {
    const timeout = Number(environment.MAILHUB_SMTP_CONNECTION_TIMEOUT ?? DEFAULT_TIMEOUT_MS);
    if (!Number.isInteger(timeout) || timeout < 1_000 || timeout > MAX_TIMEOUT_MS) {
        throw safeError(status.SERVICE_UNAVAILABLE, "SMTP connection settings are unavailable.");
    }
    return timeout;
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(Object.assign(new Error("Operation timed out."), { code: "CONNECT_TIMEOUT" })),
            timeoutMs,
        );
        operation.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error: unknown) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

function normalizeSmtpError(error: unknown): never {
    if (error instanceof AppError) throw error;

    const code = error !== null && typeof error === "object" && "code" in error
        ? String(error.code).toUpperCase()
        : "";
    const responseCode = error !== null && typeof error === "object" && "responseCode" in error
        ? Number(error.responseCode)
        : 0;

    if (code === "EAUTH" || code.includes("AUTH") || responseCode === 535 || responseCode === 534) {
        throw safeError(status.BAD_GATEWAY, "SMTP authentication failed.");
    }
    if (code.includes("TIMEOUT") || code === "ETIMEDOUT") {
        throw safeError(status.GATEWAY_TIMEOUT, "SMTP server connection timed out.");
    }
    throw safeError(status.BAD_GATEWAY, "SMTP server is unavailable or rejected the request.");
}

function addressList(addresses: string[] | undefined): string[] {
    if (!addresses) return [];
    return [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(
        (address) => z.email().safeParse(address).success,
    ))];
}

function safeRecipientDetails(recipients: unknown[] | undefined): string[] {
    if (!recipients) return [];
    const addresses = recipients.flatMap((recipient) => {
        const address = typeof recipient === "string"
            ? recipient
            : recipient !== null && typeof recipient === "object" &&
                "address" in recipient && typeof recipient.address === "string"
                ? recipient.address
                : "";
        const normalized = address.trim().toLowerCase();
        return normalized && z.email().safeParse(normalized).success ? [normalized] : [];
    });
    return [...new Set(addresses)];
}

function isValidMessageId(value: string): boolean {
    return value.length <= MAX_MESSAGE_ID_LENGTH &&
        /^<[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9.-]+>$/.test(value);
}

function sanitizeSubject(subject: string): string {
    const sanitized = subject.replace(/[\r\n]+/g, " ").trim().slice(0, 998);
    if (!sanitized) throw safeError(status.BAD_REQUEST, "Email subject is invalid.");
    return sanitized;
}

function uniqueAddresses(addresses: string[], exclude: Set<string> = new Set()): string[] {
    return [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(
        (address) => address && !exclude.has(address),
    ))];
}

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    })[character]!);
}

function quoteText(source: MailComposeSource, mode: "reply" | "reply-all" | "forward"): string {
    const separator = mode === "forward"
        ? [
            "---------- Forwarded message ----------",
            `From: ${source.from}`,
            `To: ${source.toAddresses.join(", ")}`,
            ...(source.ccAddresses.length ? [`Cc: ${source.ccAddresses.join(", ")}`] : []),
            `Subject: ${source.subject}`,
            ...(source.receivedAt ? [`Date: ${source.receivedAt.toUTCString()}`] : []),
            "",
        ].join("\n")
        : `On ${source.receivedAt?.toUTCString() ?? "an earlier date"}, ${source.from} wrote:\n`;
    const body = source.text || sanitizeHtml(source.html, { allowedTags: [], allowedAttributes: {} });
    const quotedBody = mode === "forward"
        ? body
        : body.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
    return `${separator}${quotedBody}`;
}

function quoteHtml(source: MailComposeSource): string {
    const body = source.html || `<pre>${escapeHtml(source.text)}</pre>`;
    return `<blockquote>${sanitizeHtml(body)}</blockquote>`;
}

export function createMailboxEmailService(dependencies: MailboxEmailDependencies) {
    async function getMailbox(organizationId: string, mailboxId: string) {
        let mailbox: MailboxEmailRecord | null;
        try {
            mailbox = await dependencies.repository.find(organizationId, mailboxId);
        } catch {
            throw safeError(status.INTERNAL_SERVER_ERROR, "Mailbox configuration could not be read.");
        }
        if (!mailbox) throw safeError(status.NOT_FOUND, "Mailbox not found.");

        let config: MailboxConnectionConfig;
        try {
            config = validateMailboxConnectionConfig(mailbox.connectionConfig);
        } catch {
            throw safeError(status.CONFLICT, "Mailbox connection configuration is invalid.");
        }
        if (!config.smtp) throw safeError(status.CONFLICT, "SMTP settings are not configured for this mailbox.");

        const allowedHosts = parseMailboxAllowedHosts(dependencies.getEnvironment().MAILHUB_SMTP_ALLOWED_HOSTS);
        if (!allowedHosts.has(config.smtp.host.toLowerCase())) {
            throw safeError(status.FORBIDDEN, "SMTP server host is not allowed.");
        }

        let credential: string;
        try {
            credential = dependencies.decryptCredential(mailbox, {
                organizationId: mailbox.organizationId,
                mailboxId: mailbox.id,
            });
        } catch {
            throw safeError(status.CONFLICT, "Mailbox credentials are unavailable.");
        }

        return { mailbox, config, smtp: config.smtp, credential };
    }

    async function withTransport<T>(
        organizationId: string,
        mailboxId: string,
        action: (transport: SmtpClient, mailbox: MailboxEmailRecord) => Promise<T>,
    ): Promise<T> {
        const { mailbox, config, smtp, credential } = await getMailbox(organizationId, mailboxId);
        const timeout = readTimeout(dependencies.getEnvironment());
        let addresses: string[];
        try {
            addresses = await withTimeout(dependencies.resolveHost(smtp.host), timeout);
        } catch (error) {
            if (error instanceof AppError) throw error;
            const code = error !== null && typeof error === "object" && "code" in error
                ? String(error.code).toUpperCase()
                : "";
            if (code.includes("TIMEOUT")) {
                throw safeError(status.GATEWAY_TIMEOUT, "SMTP server connection timed out.");
            }
            throw safeError(status.BAD_GATEWAY, "SMTP server host could not be resolved.");
        }
        if (addresses.length === 0 || addresses.some((address) => !isPublicMailboxAddress(address))) {
            throw safeError(status.FORBIDDEN, "SMTP server host is not allowed.");
        }

        let transport: SmtpClient;
        try {
            transport = dependencies.createTransport({
                host: addresses[0],
                port: smtp.port,
                secure: smtp.secure,
                requireTLS: !smtp.secure,
                auth: { user: smtp.username ?? config.username, pass: credential },
                tls: { servername: isIP(smtp.host) ? undefined : smtp.host },
                connectionTimeout: timeout,
                greetingTimeout: timeout,
                socketTimeout: timeout,
                logger: false,
                debug: false,
            });
        } catch {
            throw safeError(status.BAD_GATEWAY, "SMTP server connection could not be started.");
        }

        try {
            return await action(transport, mailbox);
        } catch (error) {
            return normalizeSmtpError(error);
        } finally {
            transport.close();
        }
    }

    async function verifyConnection(organizationId: string, mailboxId: string): Promise<{ connected: true }> {
        return withTransport(organizationId, mailboxId, async (transport) => {
            await withTimeout(transport.verify(), readTimeout(dependencies.getEnvironment()));
            return { connected: true };
        });
    }

    async function send(organizationId: string, mailboxId: string, input: SendEmailInput) {
        const outgoingAttachments = decodeOutgoingAttachments(input.attachments);
        return withTransport(organizationId, mailboxId, async (transport, mailbox) => {
            let to = addressList(input.to);
            let cc = addressList(input.cc);
            const bcc = addressList(input.bcc);
            let subject = input.subject ?? "";
            let text = input.text ?? "";
            let html = input.html ? sanitizeHtml(input.html) : "";
            let inReplyTo: string | undefined;
            let references: string[] | undefined;

            if (input.mode !== "new") {
                const source = await dependencies.imap.getMessage(
                    organizationId,
                    mailboxId,
                    input.folder!,
                    input.uid!,
                );
                const sourceFrom = addressList(source.replyToAddresses.length
                    ? source.replyToAddresses
                    : source.fromAddresses);
                const mailboxAddress = mailbox.email.toLowerCase();

                if (input.mode === "reply") {
                    to = uniqueAddresses(input.to ?? sourceFrom);
                } else if (input.mode === "reply-all") {
                    const excluded = new Set([mailboxAddress]);
                    to = uniqueAddresses(
                        [...sourceFrom, ...addressList(source.toAddresses), ...to],
                        excluded,
                    );
                    cc = uniqueAddresses([...addressList(source.ccAddresses), ...cc], excluded);
                }
                if (to.length === 0) {
                    throw safeError(status.BAD_REQUEST, "The source message has no valid reply recipient.");
                }

                if (input.mode === "reply" || input.mode === "reply-all") {
                    subject = input.subject ?? (/^re:\s*/i.test(source.subject) ? source.subject : `Re: ${source.subject}`);
                    const quoted = quoteText(source, input.mode);
                    text = [text, quoted].filter(Boolean).join("\n\n");
                    if (input.html || source.html) {
                        html = [html, quoteHtml(source)].filter(Boolean).join("<br>");
                    }
                    const sourceId = source.messageId && isValidMessageId(source.messageId)
                        ? source.messageId
                        : undefined;
                    const sourceReferences = source.references.filter(isValidMessageId).slice(-20);
                    if (sourceId) {
                        inReplyTo = sourceId;
                        references = [...new Set([...sourceReferences, sourceId])];
                    } else if (sourceReferences.length) {
                        references = sourceReferences;
                    }
                } else {
                    subject = input.subject ?? (/^fwd:\s*/i.test(source.subject) ? source.subject : `Fwd: ${source.subject}`);
                    const forwarded = quoteText(source, "forward");
                    text = [text, forwarded].filter(Boolean).join("\n\n");
                    if (input.html || source.html) {
                        html = [html, quoteHtml(source)].filter(Boolean).join("<br>");
                    }

                    if (outgoingAttachments.length + source.attachments.length > MAX_ATTACHMENT_COUNT) {
                        throw safeError(status.BAD_REQUEST, "Too many email attachments.");
                    }
                    let attachmentBytes = outgoingAttachments.reduce(
                        (total, attachment) => total + attachment.content.length,
                        0,
                    );
                    for (const attachment of source.attachments) {
                        if (!isAllowedAttachmentMimeType(attachment.contentType)) {
                            throw safeError(status.BAD_REQUEST, "A forwarded attachment MIME type is not supported.");
                        }
                        if (attachment.size > MAX_ATTACHMENT_FILE_BYTES) {
                            throw safeError(413, "A forwarded attachment exceeds the supported size.");
                        }
                        attachmentBytes += attachment.size;
                        if (attachmentBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
                            throw safeError(413, "Total email attachment size exceeds the supported limit.");
                        }
                    }

                    for (const attachment of source.attachments) {
                        const downloaded = await dependencies.imap.getMessageAttachment(
                            organizationId,
                            mailboxId,
                            input.folder!,
                            input.uid!,
                            attachment.index,
                        );
                        outgoingAttachments.push({
                            filename: downloaded.filename,
                            contentType: downloaded.contentType ?? attachment.contentType,
                            content: downloaded.content,
                            ...(downloaded.contentId ? { contentId: downloaded.contentId } : {}),
                            disposition: downloaded.contentDisposition === "inline" ? "inline" : "attachment",
                        });
                    }
                }
            }

            const attachments = validateOutgoingAttachments(outgoingAttachments);
            if (!to.length) throw safeError(status.BAD_REQUEST, "At least one recipient is required.");
            const mail: SendMailOptions = {
                from: mailbox.email,
                to,
                ...(cc.length ? { cc } : {}),
                ...(bcc.length ? { bcc } : {}),
                subject: sanitizeSubject(subject),
                ...(text ? { text } : {}),
                ...(html ? { html: sanitizeHtml(html) } : {}),
                ...(inReplyTo ? { inReplyTo } : {}),
                ...(references?.length ? { references } : {}),
                ...(input.marketingUnsubscribeUrl ? {
                    headers: {
                        "List-Unsubscribe": `<${input.marketingUnsubscribeUrl}>`,
                        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
                    },
                } : {}),
                ...(attachments.length
                    ? {
                        attachments: attachments.map((attachment, index) => ({
                            filename: sanitizeAttachmentFilename(attachment.filename, index),
                            contentType: attachment.contentType,
                            content: attachment.content,
                            ...(attachment.contentId ? { cid: attachment.contentId } : {}),
                            contentDisposition: attachment.disposition ?? "attachment",
                        })),
                    }
                    : {}),
            };
            const result = await withTimeout(transport.sendMail(mail), readTimeout(dependencies.getEnvironment()));
            const acceptedRecipients = safeRecipientDetails(result.accepted);
            const rejectedRecipients = safeRecipientDetails(result.rejected);
            if (acceptedRecipients.length === 0) {
                throw safeError(status.BAD_GATEWAY, "SMTP server rejected all email recipients.");
            }
            return {
                messageId: result.messageId ?? null,
                acceptedCount: acceptedRecipients.length,
                rejectedCount: rejectedRecipients.length,
                acceptedRecipients,
                rejectedRecipients,
            };
        });
    }

    return { verifyConnection, send };
}

const prismaMailboxRepository: MailboxRepository = {
    find(organizationId, mailboxId) {
        return prisma.mailbox.findFirst({
            where: { id: mailboxId, organizationId },
            select: mailboxEmailSelect,
        });
    },
};

const mailboxCredentialCipher = createMailboxCredentialCipher();

export const MailboxEmailService = createMailboxEmailService({
    repository: prismaMailboxRepository,
    getEnvironment: () => process.env,
    resolveHost: (host) => resolvePublicMailboxAddresses(host),
    createTransport: (options) => nodemailer.createTransport(options),
    decryptCredential: (envelope, context) => mailboxCredentialCipher.decrypt(envelope, context),
    imap: MailboxImapService,
});
