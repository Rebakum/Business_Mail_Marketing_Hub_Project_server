import { randomBytes } from "node:crypto";
import nodemailer, { type SendMailOptions } from "nodemailer";
import sanitizeHtml from "sanitize-html";
import status from "http-status";
import { z } from "zod";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { envVars } from "@/app/config/env";
import { AppError } from "@/app/errorHelpers/AppError";
import { createMailboxCredentialCipher, type NullableMailboxCredentialEnvelope } from "@/app/lib/mailboxCredentials";
import {
    isPublicMailboxAddress,
    MailboxNetworkPolicyError,
    resolvePublicMailboxAddresses,
} from "@/app/lib/mailboxNetwork";
import {
    MailboxConfigurationError,
    validateMailboxConnectionConfig,
    type MailboxConnectionConfig,
} from "@/app/lib/mailboxConfig";
import { prisma } from "@/app/lib/prisma";
import { classifyCampaignSubmissionResult } from "./campaignSmtpSubmission";
import type { CampaignEmailResult } from "./campaignEmailProvider";
import { sanitizeProviderMessage } from "./mailDeliveryError";
import { recordMailboxVerification } from "./mailbox.service";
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
    provider: true,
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
    NODE_ENV?: string;
    MAILHUB_SMTP_CONNECTION_TIMEOUT?: string | number;
}

interface SmtpDiagnostic {
    category: string;
    mailboxId: string;
    connectionStage: string;
}

interface SmtpTransportOptions {
    host: string;
    port: number;
    secure: boolean;
    requireTLS: boolean;
    auth: { user: string; pass: string };
    tls: { servername: string; rejectUnauthorized: true };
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
        rejectedErrors?: Array<{ recipient?: string; responseCode?: number; response?: string }>;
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
    buildRawMessage?: (mail: SendMailOptions) => Promise<Buffer>;
    decryptCredential: (
        envelope: NullableMailboxCredentialEnvelope,
        context?: { organizationId: string; mailboxId: string },
    ) => string;
    recordVerification?: typeof recordMailboxVerification;
    logDiagnostic?: (diagnostic: SmtpDiagnostic) => void;
    logSentCopyFailure?: (diagnostic: { category: "sent_copy"; connectionStage: "message_generation" | "imap_append" }) => void;
    imap: {
        appendSentMessage(
            organizationId: string,
            mailboxId: string,
            rawMessage: Buffer,
        ): Promise<boolean | null>;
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

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_MESSAGE_ID_LENGTH = 252;

async function buildRawMessage(mail: SendMailOptions): Promise<Buffer> {
    const streamTransport = nodemailer.createTransport({
        streamTransport: true,
        buffer: true,
        newline: "windows",
    });
    try {
        const result = await streamTransport.sendMail(mail);
        if (!Buffer.isBuffer(result.message)) {
            throw new Error("Nodemailer did not return a buffered message.");
        }
        return result.message;
    } finally {
        streamTransport.close();
    }
}

function logSentCopyFailure(
    dependencies: MailboxEmailDependencies,
    connectionStage: "message_generation" | "imap_append",
): void {
    const diagnostic = { category: "sent_copy" as const, connectionStage };
    if (dependencies.logSentCopyFailure) {
        dependencies.logSentCopyFailure(diagnostic);
        return;
    }
    console.error("Mail Hub sent copy could not be saved.", diagnostic);
}

function safeError(statusCode: number, message: string, cause?: unknown): AppError {
    return new AppError(statusCode, message, "", cause);
}

function isConfiguredCampaignOpenTrackingPixel(source: string | undefined): boolean {
    if (!source || !envVars.MAILHUB_PUBLIC_API_URL) return false;
    try {
        const pixelUrl = new URL(source);
        const configuredApiUrl = new URL(envVars.MAILHUB_PUBLIC_API_URL);
        return pixelUrl.protocol === "https:" &&
            configuredApiUrl.protocol === "https:" &&
            pixelUrl.origin === configuredApiUrl.origin &&
            /^\/api\/v1\/mail-hub\/t\/o\/[A-Za-z0-9_-]{43}$/.test(pixelUrl.pathname) &&
            !pixelUrl.username &&
            !pixelUrl.password &&
            !pixelUrl.search &&
            !pixelUrl.hash;
    } catch {
        return false;
    }
}

function sanitizeOutgoingHtml(html: string): string {
    return sanitizeHtml(html, {
        allowedTags: [...sanitizeHtml.defaults.allowedTags, "img"],
        allowedAttributes: {
            ...sanitizeHtml.defaults.allowedAttributes,
            img: ["src", "alt", "width", "height"],
        },
        allowedSchemes: sanitizeHtml.defaults.allowedSchemes,
        allowedSchemesByTag: {
            ...sanitizeHtml.defaults.allowedSchemesByTag,
            img: ["https"],
        },
        exclusiveFilter: (frame) =>
            frame.tag === "img" && !isConfiguredCampaignOpenTrackingPixel(frame.attribs.src),
    });
}

function plainTextFromHtml(html: string): string {
    return sanitizeHtml(html, {
        allowedTags: ["br", "p", "div", "li"],
        allowedAttributes: {},
    })
        .replace(/<\s*br\s*\/?>/gi, "\n")
        .replace(/<\/\s*(p|div|li)\s*>/gi, "\n")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
}

function messageIdForMailbox(email: string): string {
    const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
    return `<${randomBytes(16).toString("hex")}@${domain}>`;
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

function logSmtpDiagnostic(
    dependencies: MailboxEmailDependencies,
    error: unknown,
    mailboxId: string,
    connectionStage: string,
    syntheticCode?: string,
): void {
    const rawCode = error !== null && typeof error === "object" && "code" in error &&
        (typeof error.code === "string" || typeof error.code === "number")
        ? String(error.code).toUpperCase()
        : "";
    const code = syntheticCode ?? rawCode;
    const category = connectionStage === "public_ip_validation"
        ? "host_not_allowed"
        : connectionStage === "dns_resolution"
            ? "dns_failure"
            : code === "EAUTH" || code.includes("AUTH")
                ? "login_failed"
                : code.includes("TIMEOUT")
                    ? "timeout"
                    : code.includes("TLS") || code.includes("CERT") || code === "EPROTO"
                        ? "tls_certificate"
                        : connectionStage === "credential_decryption"
                            ? "credential"
                            : connectionStage === "smtp_configuration"
                                ? "configuration"
                                : "server_not_reachable";
    const diagnostic: SmtpDiagnostic = {
        category,
        mailboxId,
        connectionStage,
    };
    if (dependencies.logDiagnostic) {
        dependencies.logDiagnostic(diagnostic);
        return;
    }
    console.error("Mail Hub SMTP connection failure.", diagnostic);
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
        throw safeError(status.BAD_GATEWAY, "SMTP authentication failed.", error);
    }
    if (code.includes("TIMEOUT") || code === "ETIMEDOUT") {
        throw safeError(status.GATEWAY_TIMEOUT, "SMTP server connection timed out.", error);
    }
    if (code.includes("TLS") || code.includes("CERT") || code === "EPROTO") {
        throw safeError(status.BAD_GATEWAY, "SMTP TLS certificate verification failed.", error);
    }
    throw safeError(status.BAD_GATEWAY, "SMTP server is not reachable.", error);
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

function explicitSmtpResponseCode(error: unknown): number | null {
    if (!error || typeof error !== "object") return null;
    const value = (error as Record<string, unknown>).responseCode;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 400 || value > 599) {
        return null;
    }
    const response = (error as Record<string, unknown>).response;
    if (typeof response === "string") {
        const responseCode = response.trim().match(/^(\d{3})(?:\s|$)/)?.[1];
        if (responseCode && Number(responseCode) !== value) return null;
    }
    return value;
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
        } catch (error) {
            throw safeError(
                status.CONFLICT,
                error instanceof MailboxConfigurationError
                    ? error.message
                    : "Mailbox connection configuration is invalid.",
            );
        }
        if (!config.smtp) throw safeError(status.CONFLICT, "SMTP is not configured for this mailbox.");

        let credential: string;
        try {
            credential = dependencies.decryptCredential(mailbox, {
                organizationId: mailbox.organizationId,
                mailboxId: mailbox.id,
            });
        } catch (error) {
            logSmtpDiagnostic(dependencies, error, mailboxId, "credential_decryption");
            throw safeError(status.CONFLICT, "Mailbox credentials are unavailable.", error);
        }

        return { mailbox, config, smtp: config.smtp, credential };
    }

    async function withTransport<T>(
        organizationId: string,
        mailboxId: string,
        action: (
            transport: SmtpClient,
            mailbox: MailboxEmailRecord,
            config: MailboxConnectionConfig,
        ) => Promise<T>,
    ): Promise<T> {
        const { mailbox, config, smtp, credential } = await getMailbox(organizationId, mailboxId);
        const timeout = readTimeout(dependencies.getEnvironment());
        const deadline = Date.now() + timeout;
        const remaining = () => Math.max(1, deadline - Date.now());
        let addresses: string[];
        try {
            addresses = await withTimeout(dependencies.resolveHost(smtp.host), remaining());
        } catch (error) {
            if (error instanceof MailboxNetworkPolicyError && error.category === "host_not_allowed") {
                logSmtpDiagnostic(dependencies, error, mailboxId, "public_ip_validation");
                throw safeError(status.FORBIDDEN, "SMTP server host is not allowed.");
            }
            const code = error !== null && typeof error === "object" && "code" in error
                ? String(error.code).toUpperCase()
                : "";
            logSmtpDiagnostic(dependencies, error, mailboxId, code.includes("TIMEOUT") ? "smtp_connect" : "dns_resolution");
            if (code.includes("TIMEOUT")) {
                throw safeError(status.GATEWAY_TIMEOUT, "SMTP server connection timed out.");
            }
            throw safeError(status.BAD_GATEWAY, "SMTP server DNS lookup failed.");
        }
        if (addresses.length === 0 || addresses.some((address) => !isPublicMailboxAddress(address))) {
            logSmtpDiagnostic(dependencies, new Error("DNS address policy rejected the result."), mailboxId, "public_ip_validation");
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
                tls: { servername: smtp.host, rejectUnauthorized: true },
                connectionTimeout: remaining(),
                greetingTimeout: remaining(),
                socketTimeout: remaining(),
                logger: false,
                debug: false,
            });
        } catch (error) {
            logSmtpDiagnostic(dependencies, error, mailboxId, "smtp_configuration");
            throw safeError(status.BAD_GATEWAY, "SMTP server connection could not be started.", error);
        }

        try {
            return await withTimeout(action(transport, mailbox, config), remaining());
        } catch (error) {
            logSmtpDiagnostic(dependencies, error, mailboxId, "smtp_operation");
            return normalizeSmtpError(error);
        } finally {
            transport.close();
        }
    }

    async function verifyConnection(organizationId: string, mailboxId: string): Promise<{ connected: true }> {
        try {
            await withTransport(organizationId, mailboxId, async (transport) => {
                await withTimeout(transport.verify(), readTimeout(dependencies.getEnvironment()));
                return { connected: true };
            });
        } catch (error) {
            if (!(error instanceof AppError && error.statusCode === status.NOT_FOUND)) {
                await dependencies.recordVerification?.(organizationId, mailboxId, {
                    connected: false,
                    authenticationFailed: error instanceof AppError && /authentication failed/i.test(error.message),
                });
            }
            throw error;
        }
        await dependencies.recordVerification?.(organizationId, mailboxId, { connected: true });
        return { connected: true };
    }

    async function sendInternal(
        organizationId: string,
        mailboxId: string,
        input: SendEmailInput,
        options: { saveToSent?: boolean; messageId?: string; campaignSubmission?: boolean } = {},
    ) {
        const outgoingAttachments = decodeOutgoingAttachments(input.attachments);
        if (options.messageId && !isValidMessageId(options.messageId)) {
            throw safeError(status.BAD_REQUEST, "Campaign message ID is invalid.");
        }
        let smtpCallStarted = false;
        try {
            return await withTransport(organizationId, mailboxId, async (transport, mailbox, config) => {
            const shouldSaveToSent = options.saveToSent ?? true;
            let to = addressList(input.to);
            let cc = addressList(input.cc);
            const bcc = addressList(input.bcc);
            let subject = input.subject ?? "";
            let text = input.text ?? "";
            let html = input.html ? sanitizeOutgoingHtml(input.html) : "";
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

                if (input.mode === "reply" || input.mode === "reply-all") {
                    subject = input.subject ?? (/^re:\s*/i.test(source.subject) ? source.subject : `Re: ${source.subject}`);
                    const quoted = quoteText(source, input.mode);
                    text = [text, quoted].filter(Boolean).join("\n\n");
                    if (input.html || source.html) {
                        const typedHtml = input.html
                            ? sanitizeHtml(input.html)
                            : input.text
                                ? `<p>${escapeHtml(input.text).replace(/\r?\n/g, "<br>")}</p>`
                                : "";
                        html = [typedHtml, quoteHtml(source)].filter(Boolean).join("<br>");
                    }
                } else {
                    subject = input.subject ?? (/^fwd:\s*/i.test(source.subject) ? source.subject : `Fwd: ${source.subject}`);
                    const forwarded = quoteText(source, "forward");
                    text = [text, forwarded].filter(Boolean).join("\n\n");
                    if (input.html || source.html) {
                        const typedHtml = input.html
                            ? sanitizeHtml(input.html)
                            : input.text
                                ? `<p>${escapeHtml(input.text).replace(/\r?\n/g, "<br>")}</p>`
                                : "";
                        html = [typedHtml, quoteHtml(source)].filter(Boolean).join("<br>");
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
            let safeHtml = html ? sanitizeOutgoingHtml(html) : "";
            if (!safeHtml && text) {
                safeHtml = `<pre>${escapeHtml(text)}</pre>`;
            }
            if (!text && safeHtml) {
                text = plainTextFromHtml(safeHtml);
            }
            if (input.marketingUnsubscribeUrl) {
                const senderLine = `This email was sent by ${mailbox.email}.`;
                text = [text, senderLine].filter(Boolean).join("\n\n");
                safeHtml = `${safeHtml}<p>${escapeHtml(senderLine)}</p>`;
            }
            if (!safeHtml) safeHtml = "<p></p>";
            if (!text) text = plainTextFromHtml(safeHtml) || " ";
            const senderDomain = mailbox.email.slice(mailbox.email.lastIndexOf("@") + 1).toLowerCase();
            if (!senderDomain) {
                throw safeError(status.SERVICE_UNAVAILABLE, "Mailbox sender address is unavailable.");
            }
            const mail: SendMailOptions = {
                from: mailbox.email,
                to,
                ...(cc.length ? { cc } : {}),
                ...(bcc.length ? { bcc } : {}),
                subject: sanitizeSubject(subject),
                text,
                html: safeHtml,
                messageId: options.messageId ?? messageIdForMailbox(mailbox.email),
                date: new Date(),
                xMailer: false,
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
            let sentCopySaved: boolean | undefined;
            let rawMessage: Buffer | undefined;
            if (shouldSaveToSent && config.saveToSent && config.imap) {
                try {
                    rawMessage = await (dependencies.buildRawMessage ?? buildRawMessage)(mail);
                } catch {
                    sentCopySaved = false;
                    logSentCopyFailure(dependencies, "message_generation");
                }
            }

            let result: Awaited<ReturnType<SmtpClient["sendMail"]>>;
            try {
                smtpCallStarted = true;
                result = await withTimeout(
                    transport.sendMail(rawMessage ? { ...mail, raw: rawMessage } : mail),
                    readTimeout(dependencies.getEnvironment()),
                );
            } catch (error) {
                if (!options.campaignSubmission) throw error;
                logSmtpDiagnostic(dependencies, error, mailboxId, "smtp_operation");
                const responseCode = explicitSmtpResponseCode(error);
                const providerMessage = sanitizeProviderMessage(error);
                const command = error && typeof error === "object" &&
                    "command" in error && typeof error.command === "string"
                    ? error.command.trim()
                    : "";
                const explicitlyRejected = responseCode !== null &&
                    /^RCPT\s+TO(?:\s|:|$)/i.test(command) &&
                    to.length === 1 && cc.length === 0 && bcc.length === 0;
                return {
                    messageId: options.messageId ?? null,
                    acceptedCount: 0,
                    rejectedCount: explicitlyRejected ? 1 : 0,
                    acceptedRecipients: [],
                    rejectedRecipients: explicitlyRejected ? to : [],
                    outcome: explicitlyRejected ? "rejected" as const : "unknown" as const,
                    providerResponseCode: responseCode,
                    providerMessage,
                };
            }
            const acceptedRecipients = safeRecipientDetails(result.accepted);
            const rejectedRecipients = safeRecipientDetails(result.rejected);
            if (acceptedRecipients.length === 0 && !options.campaignSubmission) {
                throw safeError(status.BAD_GATEWAY, "SMTP server rejected all email recipients.");
            }

            if (shouldSaveToSent && config.saveToSent && config.imap && rawMessage) {
                try {
                    const saved = await dependencies.imap.appendSentMessage(
                        organizationId,
                        mailbox.id,
                        rawMessage,
                    );
                    if (saved === false) {
                        sentCopySaved = false;
                        logSentCopyFailure(dependencies, "imap_append");
                    } else if (saved === true) {
                        sentCopySaved = true;
                    }
                } catch {
                    sentCopySaved = false;
                    logSentCopyFailure(dependencies, "imap_append");
                }
            }
            const rejectedError = result.rejectedErrors?.find((entry) =>
                entry.recipient?.trim().toLowerCase() === to[0]?.trim().toLowerCase() &&
                (Number.isInteger(entry.responseCode) &&
                    (entry.responseCode ?? 0) >= 400 &&
                    (entry.responseCode ?? 0) <= 599 ||
                    typeof entry.response === "string"));
            const responseCodeValue = rejectedError?.responseCode;
            const responseCode = typeof responseCodeValue === "number" &&
                Number.isInteger(responseCodeValue) &&
                responseCodeValue >= 400 &&
                responseCodeValue <= 599
                ? responseCodeValue
                : null;
            const providerMessage = typeof rejectedError?.response === "string"
                ? sanitizeProviderMessage({ response: rejectedError.response })
                : null;
            const sendResult = {
                messageId: result.messageId ?? null,
                acceptedCount: acceptedRecipients.length,
                rejectedCount: rejectedRecipients.length,
                acceptedRecipients,
                rejectedRecipients,
                ...(options.campaignSubmission ? {
                    outcome: classifyCampaignSubmissionResult({
                        messageId: result.messageId ?? null,
                        acceptedCount: acceptedRecipients.length,
                        rejectedCount: rejectedRecipients.length,
                        acceptedRecipients,
                        rejectedRecipients,
                    }, to[0] ?? "", options.messageId ?? ""),
                    providerResponseCode: responseCode,
                    providerMessage,
                } : {}),
                ...(sentCopySaved === undefined ? {} : { sentCopySaved }),
            };
            return sendResult;
            });
        } catch (error) {
            if (options.campaignSubmission && smtpCallStarted) {
                logSmtpDiagnostic(dependencies, error, mailboxId, "smtp_operation");
                return {
                    messageId: options.messageId ?? null,
                    acceptedCount: 0,
                    rejectedCount: 0,
                    acceptedRecipients: [],
                    rejectedRecipients: [],
                    outcome: "unknown" as const,
                    providerResponseCode: null,
                    providerMessage: sanitizeProviderMessage(error),
                };
            }
            throw error;
        }
    }

    async function send(
        organizationId: string,
        mailboxId: string,
        input: SendEmailInput,
        options: { saveToSent?: boolean } = {},
    ) {
        return sendInternal(organizationId, mailboxId, input, options);
    }

    async function sendCampaign(
        organizationId: string,
        mailboxId: string,
        input: SendEmailInput,
        options: { saveToSent?: boolean; messageId: string },
    ): Promise<CampaignEmailResult> {
        const result = await sendInternal(organizationId, mailboxId, input, {
            ...options,
            campaignSubmission: true,
        });
        if (
            result.outcome === "accepted" ||
            result.outcome === "rejected" ||
            result.outcome === "unknown"
        ) {
            return {
                messageId: result.messageId,
                acceptedCount: result.acceptedCount,
                rejectedCount: result.rejectedCount,
                acceptedRecipients: result.acceptedRecipients,
                rejectedRecipients: result.rejectedRecipients,
                outcome: result.outcome,
                providerResponseCode: result.providerResponseCode ?? null,
                providerMessage: result.providerMessage ?? null,
            };
        }
        return {
            messageId: options.messageId,
            acceptedCount: 0,
            rejectedCount: 0,
            acceptedRecipients: [],
            rejectedRecipients: [],
            outcome: "unknown",
            providerResponseCode: null,
            providerMessage: null,
        };
    }

    return { verifyConnection, send, sendCampaign };
}

const prismaMailboxRepository: MailboxRepository = {
    find(organizationId, mailboxId) {
        return prisma.mailbox.findFirst({
            where: { id: mailboxId, organizationId },
            select: mailboxEmailSelect,
        });
    },
};

const mailboxCredentialCipher = createMailboxCredentialCipher(() => envVars);

export const MailboxEmailService = createMailboxEmailService({
    repository: prismaMailboxRepository,
    getEnvironment: () => envVars,
    resolveHost: (host) => resolvePublicMailboxAddresses(host),
    createTransport: (options) => nodemailer.createTransport(options),
    decryptCredential: (envelope, context) => mailboxCredentialCipher.decrypt(envelope, context),
    recordVerification: recordMailboxVerification,
    imap: MailboxImapService,
});
