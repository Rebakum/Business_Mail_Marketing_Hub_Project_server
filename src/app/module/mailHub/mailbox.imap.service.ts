import { ImapFlow, type ImapFlowOptions, type MessageStructureObject } from "imapflow";
import { simpleParser } from "mailparser";
import type { AddressObject } from "mailparser";
import sanitizeHtml from "sanitize-html";
import status from "http-status";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { envVars } from "@/app/config/env";
import { AppError } from "@/app/errorHelpers/AppError";
import {
    isPublicMailboxAddress,
    MailboxNetworkPolicyError,
    resolveMailboxAddresses,
} from "@/app/lib/mailboxNetwork";
import {
    createMailboxCredentialCipher,
    type NullableMailboxCredentialEnvelope,
} from "@/app/lib/mailboxCredentials";
import {
    MailboxConfigurationError,
    validateMailboxConnectionConfig,
    type MailboxConnectionConfig,
    type MailboxImapConnectionConfig,
} from "@/app/lib/mailboxConfig";
import { prisma } from "@/app/lib/prisma";
import { signCursor, verifySignedCursor } from "@/app/lib/signedCursor";
import { recordMailboxVerification } from "./mailbox.service";
import {
    isAllowedAttachmentMimeType,
    MAX_ATTACHMENT_FILE_BYTES,
    sanitizeAttachmentFilename,
} from "./mailboxAttachment";

const mailboxImapSelect = {
    id: true,
    organizationId: true,
    connectionConfig: true,
    credentialCiphertext: true,
    credentialNonce: true,
    credentialAuthTag: true,
    credentialKeyVersion: true,
} satisfies Prisma.MailboxSelect;

type MailboxImapRecord = Prisma.MailboxGetPayload<{ select: typeof mailboxImapSelect }>;

interface MailboxRepository {
    find(organizationId: string, mailboxId: string): Promise<MailboxImapRecord | null>;
    countDrafts(organizationId: string, mailboxId: string): Promise<number>;
}

export interface MailboxImapEnvironment {
    MAILHUB_IMAP_CONNECTION_TIMEOUT?: string | number;
    MAILHUB_CURSOR_SIGNING_KEY?: string;
}

interface ImapDependencies {
    repository: MailboxRepository;
    getEnvironment: () => MailboxImapEnvironment;
    resolveHost: (host: string) => Promise<string[]>;
    createClient: (options: ImapFlowOptions) => ImapFlow;
    decryptCredential: (
        envelope: NullableMailboxCredentialEnvelope,
        context?: { organizationId: string; mailboxId: string },
    ) => string;
    recordVerification?: typeof recordMailboxVerification;
    logDiagnostic?: (diagnostic: ImapDiagnostic) => void;
}

interface ImapDiagnostic {
    category: string;
    mailboxId: string;
    connectionStage: string;
}

interface MessageSummary {
    uid: number;
    subject: string;
    from: string;
    to: string;
    receivedAt: Date | null;
    unread: boolean;
    preview: string;
    bounceReport: boolean;
}

interface MailboxCursor {
    version: 1;
    organizationId: string;
    mailboxId: string;
    folder: string;
    uidValidity: string;
    beforeUid: number;
    query: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_PAGE_SIZE = 100;
const MAX_SEARCH_WINDOW = 500;
const PREVIEW_LENGTH = 240;
const MAX_MESSAGE_PREVIEW_BYTES = 64 * 1024;
function safeError(statusCode: number, message: string): AppError {
    return new AppError(statusCode, message);
}

function logImapDiagnostic(
    dependencies: ImapDependencies,
    error: unknown,
    mailboxId: string,
    connectionStage: string,
    syntheticCode?: string,
): void {
    const rawCode = error !== null && typeof error === "object" && "code" in error
        ? String(error.code).toUpperCase()
        : "";
    const code = syntheticCode ?? rawCode;
    const category = connectionStage === "public_ip_validation"
        ? "host_not_allowed"
        : connectionStage === "dns_resolution"
            ? "dns_failure"
            : code.includes("AUTH") || code === "LOGINFAILED"
                ? "login_failed"
                : code.includes("TIMEOUT")
                    ? "timeout"
                    : code.includes("TLS") || code.includes("CERT") || code === "EPROTO"
                        ? "tls_certificate"
                        : connectionStage === "credential_decryption"
                            ? "credential"
                            : connectionStage === "connection_configuration" || connectionStage === "mailbox_configuration"
                                ? "configuration"
                                : "server_not_reachable";
    const diagnostic: ImapDiagnostic = {
        category,
        mailboxId,
        connectionStage,
    };
    if (dependencies.logDiagnostic) {
        dependencies.logDiagnostic(diagnostic);
        return;
    }
    console.error("Mail Hub IMAP connection failure.", diagnostic);
}

function readTimeout(environment: MailboxImapEnvironment): number {
    const timeout = Number(environment.MAILHUB_IMAP_CONNECTION_TIMEOUT ?? DEFAULT_TIMEOUT_MS);
    if (!Number.isInteger(timeout) || timeout < 1_000 || timeout > MAX_TIMEOUT_MS) {
        throw safeError(status.SERVICE_UNAVAILABLE, "Mailbox connection settings are unavailable.");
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

function parseCursor(cursor: string, key: string): MailboxCursor {
    const payload = verifySignedCursor(cursor, key, "Mailbox cursor is invalid or expired.");

    if (
        payload === null ||
        typeof payload !== "object" ||
        !("version" in payload) ||
        !("organizationId" in payload) ||
        !("mailboxId" in payload) ||
        !("folder" in payload) ||
        !("uidValidity" in payload) ||
        !("beforeUid" in payload) ||
        !("query" in payload) ||
        payload.version !== 1 ||
        typeof payload.organizationId !== "string" ||
        typeof payload.mailboxId !== "string" ||
        typeof payload.folder !== "string" ||
        typeof payload.uidValidity !== "string" ||
        typeof payload.beforeUid !== "number" ||
        typeof payload.query !== "string" ||
        !Number.isSafeInteger(payload.beforeUid) ||
        payload.beforeUid < 1
    ) {
        throw safeError(status.BAD_REQUEST, "Mailbox cursor is invalid or expired.");
    }

    return payload as MailboxCursor;
}

function createCursor(payload: MailboxCursor, key: string): string {
    return signCursor(payload, key);
}

function addressText(address: AddressObject | AddressObject[] | undefined): string {
    if (!address) return "";
    return Array.isArray(address)
        ? address.map((item) => item.text).filter(Boolean).join(", ")
        : address.text;
}

function addressValues(address: AddressObject | AddressObject[] | undefined): string[] {
    if (!address) return [];
    return (Array.isArray(address) ? address : [address])
        .flatMap((item) => item.value.map(({ address: value }) => value ?? "").filter(Boolean));
}

function receivedDate(
    internalDate: Date | string | undefined,
    parsedDate: Date | string | undefined,
): Date | null {
    if (internalDate instanceof Date) return internalDate;
    if (typeof internalDate === "string") {
        const date = new Date(internalDate);
        if (!Number.isNaN(date.getTime())) return date;
    }
    if (parsedDate instanceof Date) return parsedDate;
    if (typeof parsedDate === "string") {
        const date = new Date(parsedDate);
        return Number.isNaN(date.getTime()) ? null : date;
    }
    return null;
}

function formatSender(message: Awaited<ReturnType<typeof simpleParser>>): string {
    return addressText(message.from);
}

function formatRecipients(message: Awaited<ReturnType<typeof simpleParser>>): string {
    return [
        addressText(message.to),
        addressText(message.cc),
    ].filter(Boolean).join(", ");
}

async function parseMessage(source: Buffer): Promise<Awaited<ReturnType<typeof simpleParser>>> {
    if (source.length > MAX_SOURCE_BYTES) {
        throw safeError(413, "Mailbox message exceeds the supported size.");
    }

    return simpleParser(source, {
        skipImageLinks: true,
        maxHtmlLengthToParse: MAX_SOURCE_BYTES,
    });
}

function sanitizedHtml(html: string | false | undefined): string {
    if (!html) return "";
    return sanitizeHtml(html);
}

function isDeliveryStatusReport(bodyStructure?: MessageStructureObject): boolean {
    if (!bodyStructure || bodyStructure.type.toLowerCase() !== "multipart/report") return false;
    const reportType = Object.entries(bodyStructure.parameters ?? {})
        .find(([name]) => name.toLowerCase() === "report-type")?.[1];
    return reportType?.toLowerCase() === "delivery-status";
}

function normalizeError(error: unknown): never {
    if (error instanceof AppError) throw error;

    const code = error !== null && typeof error === "object" && "code" in error
        ? String(error.code).toUpperCase()
        : "";
    const message = error !== null && typeof error === "object" && "message" in error
        ? String(error.message)
        : "";

    if (code.includes("AUTH") || code === "LOGINFAILED") {
        throw safeError(status.BAD_GATEWAY, "Mailbox authentication failed.");
    }
    if (code.includes("TIMEOUT")) {
        throw safeError(status.GATEWAY_TIMEOUT, "Mailbox server connection timed out.");
    }
    if (code.includes("TLS") || code.includes("CERT") || code === "EPROTO") {
        throw safeError(status.BAD_GATEWAY, "Mailbox TLS certificate verification failed.");
    }
    if (
        code.includes("NOTSUPPORTED") ||
        code.includes("NOT_SUPPORTED") ||
        code.includes("UNSUPPORTED") ||
        /not supported|unsupported|unknown command/i.test(message)
    ) {
        throw safeError(status.NOT_IMPLEMENTED, "Mailbox server does not support this operation.");
    }
    throw safeError(status.BAD_GATEWAY, "Mailbox server is not reachable.");
}

export function createMailboxImapService(dependencies: ImapDependencies) {
    async function getMailbox(organizationId: string, mailboxId: string) {
        let mailbox: MailboxImapRecord | null;
        try {
            mailbox = await dependencies.repository.find(organizationId, mailboxId);
        } catch {
            throw safeError(status.INTERNAL_SERVER_ERROR, "Mailbox configuration could not be read.");
        }
        if (!mailbox) {
            throw safeError(status.NOT_FOUND, "Mailbox not found.");
        }

        let config: MailboxConnectionConfig;
        try {
            config = validateMailboxConnectionConfig(mailbox.connectionConfig);
        } catch (error) {
            logImapDiagnostic(dependencies, new Error("Invalid configuration."), mailboxId, "mailbox_configuration");
            throw safeError(
                status.CONFLICT,
                error instanceof MailboxConfigurationError
                    ? error.message
                    : "Mailbox connection configuration is invalid.",
            );
        }
        if (!config.imap) {
            throw safeError(status.CONFLICT, "IMAP is not configured for this mailbox.");
        }

        let credential: string;
        try {
            credential = dependencies.decryptCredential(mailbox, {
                organizationId: mailbox.organizationId,
                mailboxId: mailbox.id,
            });
        } catch (error) {
            logImapDiagnostic(dependencies, error, mailboxId, "credential_decryption");
            throw safeError(status.CONFLICT, "Mailbox credentials are unavailable.");
        }

        return {
            mailbox,
            imap: {
                ...config.imap,
                username: config.imap.username ?? config.username,
            } satisfies MailboxImapConnectionConfig,
            credential,
        };
    }

    async function withClient<T>(
        organizationId: string,
        mailboxId: string,
        action: (client: ImapFlow) => Promise<T>,
    ): Promise<T> {
        const { imap, credential } = await getMailbox(organizationId, mailboxId);
        let timeout: number;
        try {
            timeout = readTimeout(dependencies.getEnvironment());
        } catch (error) {
            logImapDiagnostic(dependencies, error, mailboxId, "connection_configuration");
            throw error;
        }
        const deadline = Date.now() + timeout;
        const remaining = () => Math.max(1, deadline - Date.now());
        let addresses: string[];
        try {
            addresses = await withTimeout(dependencies.resolveHost(imap.host), remaining());
        } catch (error) {
            if (error instanceof MailboxNetworkPolicyError && error.category === "host_not_allowed") {
                logImapDiagnostic(dependencies, error, mailboxId, "public_ip_validation");
                throw safeError(status.FORBIDDEN, "Mailbox server host is not allowed.");
            }
            const timedOut = error !== null && typeof error === "object" && "code" in error &&
                String(error.code).toUpperCase().includes("TIMEOUT");
            logImapDiagnostic(dependencies, error, mailboxId, timedOut ? "imap_connect" : "dns_resolution");
            if (timedOut) {
                throw safeError(status.GATEWAY_TIMEOUT, "Mailbox server connection timed out.");
            }
            throw safeError(status.BAD_GATEWAY, "Mailbox server DNS lookup failed.");
        }
        if (addresses.length === 0 || addresses.some((address) => !isPublicMailboxAddress(address))) {
            logImapDiagnostic(dependencies, new Error("DNS address policy rejected the result."), mailboxId, "public_ip_validation");
            throw safeError(status.FORBIDDEN, "Mailbox server host is not allowed.");
        }

        let client: ImapFlow;
        try {
            client = dependencies.createClient({
                host: addresses[0],
                servername: imap.host,
                port: imap.port,
                secure: imap.secure,
                doSTARTTLS: !imap.secure,
                tls: { servername: imap.host, rejectUnauthorized: true },
                auth: { user: imap.username, pass: credential },
                connectionTimeout: remaining(),
                greetingTimeout: remaining(),
                socketTimeout: remaining(),
                maxLiteralSize: MAX_SOURCE_BYTES,
                maxResponseSize: MAX_SOURCE_BYTES + 64 * 1024,
                logger: false,
            });
        } catch (error) {
            logImapDiagnostic(dependencies, error, mailboxId, "imap_client_creation");
            throw safeError(status.BAD_GATEWAY, "Mailbox server connection could not be started.");
        }

        let connected = false;
        let connectionStage = "imap_connect";
        try {
            await withTimeout(client.connect(), remaining());
            connected = true;
            if (!client.secureConnection) {
                throw Object.assign(new Error("IMAP TLS was not negotiated."), { code: "ERR_TLS_NOT_NEGOTIATED" });
            }
            connectionStage = "imap_operation";
            return await withTimeout(action(client), remaining());
        } catch (error) {
            logImapDiagnostic(dependencies, error, mailboxId, connectionStage);
            return normalizeError(error);
        } finally {
            if (!connected || Date.now() >= deadline) {
                client.close();
            } else {
                try {
                    await withTimeout(client.logout(), remaining());
                } catch (error) {
                    logImapDiagnostic(dependencies, error, mailboxId, "connection_cleanup");
                    client.close();
                }
            }
        }
    }

    async function listFolders(organizationId: string, mailboxId: string) {
        return withClient(organizationId, mailboxId, async (client) => {
            const folders = await client.list();
            return folders.map(({ path, delimiter, specialUse }) => ({ path, delimiter, specialUse }));
        });
    }

    async function appendSentMessage(
        organizationId: string,
        mailboxId: string,
        rawMessage: Buffer,
    ): Promise<boolean | null> {
        return withClient(organizationId, mailboxId, async (client) => {
            const sentFolder = resolveFolderPath(await client.list(), "sent");
            if (!sentFolder) return null;
            const result = await client.append(sentFolder, rawMessage, ["\\Seen"]);
            return result !== false;
        });
    }

    async function getCounts(organizationId: string, mailboxId: string) {
        const counts = await withClient(organizationId, mailboxId, async (client) => {
            const folders = await client.list();
            const resolveFolder = (specialUse: string, fallbacks: string[]) =>
                folders.find((item) => item.specialUse?.toLowerCase() === specialUse.toLowerCase())?.path ??
                folders.find((item) => fallbacks.includes(item.path.toLowerCase()))?.path;
            const paths = {
                inbox: resolveFolder("\\Inbox", ["inbox"]),
                sent: resolveFolder("\\Sent", ["sent", "sent items", "sent messages"]),
                drafts: resolveFolder("\\Drafts", ["drafts"]),
                trash: resolveFolder("\\Trash", ["trash", "deleted items", "deleted messages"]),
            };
            const counts: Record<keyof typeof paths, { total: number; unread: number; read: number }> = {
                inbox: { total: 0, unread: 0, read: 0 },
                sent: { total: 0, unread: 0, read: 0 },
                drafts: { total: 0, unread: 0, read: 0 },
                trash: { total: 0, unread: 0, read: 0 },
            };

            for (const [kind, path] of Object.entries(paths) as Array<[keyof typeof paths, string | undefined]>) {
                if (!path) continue;
                await client.mailboxOpen(path, { readOnly: true });
                const all = await client.search({ all: true }, { uid: true });
                const unseen = await client.search({ seen: false }, { uid: true });
                const total = Array.isArray(all) ? all.length : 0;
                const unread = Array.isArray(unseen) ? unseen.length : 0;
                counts[kind] = { total, unread, read: Math.max(0, total - unread) };
            }

            return counts;
        });
        const savedDraftCount = await dependencies.repository.countDrafts(organizationId, mailboxId);
        counts.drafts.total += savedDraftCount;
        counts.drafts.read += savedDraftCount;
        return counts;
    }

    async function scanRecentDsnMessages(
        organizationId: string,
        mailboxId: string,
        since: Date,
        limit = 200,
    ): Promise<Array<{ source: Buffer; receivedAt: Date | null }>> {
        if (!Number.isFinite(since.getTime()) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
            throw safeError(status.BAD_REQUEST, "Mailbox DSN scan options are invalid.");
        }
        return withClient(organizationId, mailboxId, async (client) => {
            await client.mailboxOpen("INBOX", { readOnly: true });
            const result = await client.search({ since }, { uid: true });
            if (!Array.isArray(result)) {
                throw safeError(status.BAD_GATEWAY, "Mailbox DSN search failed.");
            }
            const uids = [...new Set(result.filter((uid) => Number.isSafeInteger(uid) && uid > 0))]
                .sort((left, right) => right - left)
                .slice(0, limit);
            if (uids.length === 0) return [];

            const messages: Array<{ source: Buffer; receivedAt: Date | null }> = [];
            for await (const message of client.fetch(
                uids.join(","),
                { uid: true, source: true, internalDate: true },
                { uid: true },
            )) {
                const receivedAt = message.internalDate ? new Date(message.internalDate) : null;
                if (
                    !message.source ||
                    (receivedAt && (!Number.isFinite(receivedAt.getTime()) || receivedAt < since))
                ) continue;
                messages.push({
                    source: message.source,
                    receivedAt,
                });
            }
            return messages;
        });
    }

    async function assertFolderExists(client: ImapFlow, folder: string): Promise<void> {
        const folders = await client.list();
        const exists = folders.some((item) =>
            item.path === folder ||
            (folder.toUpperCase() === "INBOX" && item.path.toUpperCase() === "INBOX"),
        );
        if (!exists) throw safeError(status.NOT_FOUND, "Mailbox folder not found.");
    }

    async function testConnection(organizationId: string, mailboxId: string): Promise<{ connected: true }> {
        try {
            await withClient(organizationId, mailboxId, async () => ({ connected: true as const }));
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

    async function listMessages(
        organizationId: string,
        mailboxId: string,
        folder: string,
        limit: number,
        cursor?: string,
        query?: string,
    ) {
        const environment = dependencies.getEnvironment();
        const cursorKey = environment.MAILHUB_CURSOR_SIGNING_KEY;
        if (!cursorKey || Buffer.byteLength(cursorKey) < 32) {
            throw safeError(status.SERVICE_UNAVAILABLE, "Mailbox pagination is not configured.");
        }
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
            throw safeError(status.BAD_REQUEST, "Mailbox page size is invalid.");
        }
        const parsedCursor = cursor ? parseCursor(cursor, cursorKey) : undefined;
        if (parsedCursor && (
            parsedCursor.organizationId !== organizationId ||
            parsedCursor.mailboxId !== mailboxId ||
            parsedCursor.folder !== folder ||
            parsedCursor.query !== (query ?? "")
        )) {
            throw safeError(status.BAD_REQUEST, "Mailbox cursor is invalid or expired.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            const mailbox = await client.mailboxOpen(folder, { readOnly: true });
            const uidValidity = mailbox.uidValidity.toString();
            if (parsedCursor && parsedCursor.uidValidity !== uidValidity) {
                throw safeError(status.BAD_REQUEST, "Mailbox cursor is invalid or expired.");
            }

            const newestUid = mailbox.uidNext - 1;
            const oldestSearchUid = Math.max(1, newestUid - MAX_SEARCH_WINDOW + 1);
            const result = query
                ? await client.search({
                    uid: `${oldestSearchUid}:${Math.max(1, newestUid)}`,
                    or: [{ from: query }, { subject: query }, { text: query }],
                }, { uid: true })
                : await client.search({ all: true }, { uid: true });
            const matchingUids = Array.isArray(result)
                ? result.filter((uid) => Number.isSafeInteger(uid) && uid > 0)
                : [];
            const unreadResult = await client.search(
                query
                    ? { seen: false, uid: `${oldestSearchUid}:${Math.max(1, newestUid)}` }
                    : { seen: false },
                { uid: true },
            );
            const matchingUidSet = query ? new Set(matchingUids) : null;
            const unreadCount = Array.isArray(unreadResult)
                ? unreadResult.filter((uid) =>
                    Number.isSafeInteger(uid) &&
                    uid > 0 &&
                    (!matchingUidSet || matchingUidSet.has(uid)),
                ).length
                : 0;
            const orderedUids = matchingUids
                .sort((left, right) => right - left);
            const searchWindow = query ? orderedUids.slice(0, MAX_SEARCH_WINDOW) : orderedUids;
            const candidates = searchWindow.filter((uid) =>
                !parsedCursor || uid < parsedCursor.beforeUid,
            );
            const pageUids = candidates.slice(0, limit + 1);
            const hasMore = pageUids.length > limit;
            const selectedUids = pageUids.slice(0, limit);
            const messages: MessageSummary[] = [];

            for (const uid of selectedUids) {
                const fetched = await client.fetchOne(
                    String(uid),
                    {
                        uid: true,
                        envelope: true,
                        flags: true,
                        internalDate: true,
                        bodyStructure: true,
                        source: { maxLength: MAX_MESSAGE_PREVIEW_BYTES },
                    },
                    { uid: true },
                );
                if (!fetched || !fetched.source || fetched.source.length > MAX_SOURCE_BYTES) continue;

                const parsed = await parseMessage(fetched.source);
                messages.push({
                    uid,
                    subject: parsed.subject ?? "",
                    from: formatSender(parsed),
                    to: formatRecipients(parsed),
                    receivedAt: receivedDate(fetched.internalDate, parsed.date),
                    unread: !fetched.flags?.has("\\Seen"),
                    preview: (parsed.text ?? "").replace(/\s+/g, " ").trim().slice(0, PREVIEW_LENGTH),
                    bounceReport: isDeliveryStatusReport(fetched.bodyStructure),
                });
            }

            const lastUid = selectedUids.at(-1);
            const nextCursor = hasMore && lastUid !== undefined
                ? createCursor({
                    version: 1,
                    organizationId,
                    mailboxId,
                    folder,
                    uidValidity,
                    beforeUid: lastUid,
                    query: query ?? "",
                }, cursorKey)
                : null;

            return {
                messages,
                nextCursor,
                uidValidity,
                counts: {
                    total: matchingUids.length,
                    unread: unreadCount,
                    read: Math.max(0, matchingUids.length - unreadCount),
                },
            };
        });
    }

    async function getMessage(
        organizationId: string,
        mailboxId: string,
        folder: string,
        uid: number,
        expectedUidValidity?: string,
    ) {
        if (!Number.isSafeInteger(uid) || uid < 1) {
            throw safeError(status.BAD_REQUEST, "Message identifier is invalid.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            const mailbox = await client.mailboxOpen(folder, { readOnly: true });
            if (expectedUidValidity !== undefined && mailbox.uidValidity.toString() !== expectedUidValidity) {
                throw safeError(status.CONFLICT, "Mailbox messages changed. Refresh the folder and try again.");
            }
            const fetched = await client.fetchOne(
                String(uid),
                { uid: true, envelope: true, flags: true, internalDate: true, source: true },
                { uid: true },
            );
            if (!fetched || !fetched.source) {
                throw safeError(status.NOT_FOUND, "Mailbox message not found.");
            }
            if (fetched.source.length > MAX_SOURCE_BYTES) {
                throw safeError(413, "Mailbox message exceeds the supported size.");
            }

            const parsed = await parseMessage(fetched.source);
            return {
                uid,
                uidValidity: mailbox.uidValidity.toString(),
                subject: parsed.subject ?? "",
                from: formatSender(parsed),
                to: formatRecipients(parsed),
                fromAddresses: addressValues(parsed.from),
                toAddresses: addressValues(parsed.to),
                ccAddresses: addressValues(parsed.cc),
                replyToAddresses: addressValues(parsed.replyTo),
                cc: addressText(parsed.cc),
                replyTo: addressText(parsed.replyTo),
                receivedAt: receivedDate(fetched.internalDate, parsed.date),
                unread: !fetched.flags?.has("\\Seen"),
                text: parsed.text ?? "",
                html: sanitizedHtml(parsed.html),
                messageId: parsed.messageId ?? null,
                inReplyTo: parsed.inReplyTo ?? null,
                references: Array.isArray(parsed.references)
                    ? parsed.references
                    : parsed.references
                        ? [parsed.references]
                        : [],
                attachments: parsed.attachments.map((attachment, index) => ({
                    index,
                    filename: sanitizeAttachmentFilename(attachment.filename, index),
                    contentType: isAllowedAttachmentMimeType(attachment.contentType)
                        ? attachment.contentType
                        : "application/octet-stream",
                    size: attachment.size,
                    contentId: attachment.cid ?? attachment.contentId ?? null,
                    contentDisposition: attachment.contentDisposition ?? "attachment",
                })),
            };
        });
    }

    async function getMessageAttachment(
        organizationId: string,
        mailboxId: string,
        folder: string,
        uid: number,
        attachmentIndex: number,
        expectedUidValidity?: string,
    ) {
        if (!Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(attachmentIndex) || attachmentIndex < 0) {
            throw safeError(status.BAD_REQUEST, "Attachment identifier is invalid.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            const mailbox = await client.mailboxOpen(folder, { readOnly: true });
            if (expectedUidValidity !== undefined && mailbox.uidValidity.toString() !== expectedUidValidity) {
                throw safeError(status.CONFLICT, "Mailbox messages changed. Refresh the folder and try again.");
            }
            const fetched = await client.fetchOne(
                String(uid),
                { uid: true, internalDate: true, source: true },
                { uid: true },
            );
            if (!fetched || !fetched.source) {
                throw safeError(status.NOT_FOUND, "Mailbox message not found.");
            }

            const parsed = await parseMessage(fetched.source);
            const attachment = parsed.attachments[attachmentIndex];
            if (!attachment) throw safeError(status.NOT_FOUND, "Mailbox attachment not found.");
            if (!isAllowedAttachmentMimeType(attachment.contentType)) {
                throw safeError(status.BAD_REQUEST, "Mailbox attachment MIME type is not supported.");
            }
            if (attachment.content.length > MAX_ATTACHMENT_FILE_BYTES) {
                throw safeError(413, "Mailbox attachment exceeds the supported size.");
            }

            return {
                filename: sanitizeAttachmentFilename(attachment.filename, attachmentIndex),
                content: Buffer.from(attachment.content),
                size: attachment.size,
                contentType: attachment.contentType,
                contentId: attachment.cid ?? attachment.contentId ?? null,
                contentDisposition: attachment.contentDisposition ?? "attachment",
            };
        });
    }

    async function assertMessageExists(client: ImapFlow, uid: number): Promise<void> {
        const message = await client.fetchOne(String(uid), { uid: true }, { uid: true });
        if (!message) throw safeError(status.NOT_FOUND, "Mailbox message not found.");
    }

    async function setMessageRead(
        organizationId: string,
        mailboxId: string,
        folder: string,
        uid: number,
        read: boolean,
        expectedUidValidity: string,
    ) {
        if (!Number.isSafeInteger(uid) || uid < 1) {
            throw safeError(status.BAD_REQUEST, "Message identifier is invalid.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            const mailbox = await client.mailboxOpen(folder);
            if (mailbox.uidValidity.toString() !== expectedUidValidity) {
                throw safeError(status.CONFLICT, "Mailbox messages changed. Refresh the folder and try again.");
            }
            await assertMessageExists(client, uid);
            let updated: boolean | void;
            if (read) {
                updated = await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
            } else {
                updated = await client.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true });
            }
            if (updated === false) {
                throw safeError(status.BAD_GATEWAY, "Mailbox server could not update the message.");
            }
            return { uid, unread: !read };
        });
    }

    async function setMessagesRead(
        organizationId: string,
        mailboxId: string,
        folder: string,
        uids: number[],
        read: boolean,
        expectedUidValidity: string,
    ) {
        if (!uids.length || uids.some((uid) => !Number.isSafeInteger(uid) || uid < 1)) {
            throw safeError(status.BAD_REQUEST, "Message identifiers are invalid.");
        }
        if (new Set(uids).size !== uids.length) {
            throw safeError(status.BAD_REQUEST, "Message identifiers must be unique.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            const mailbox = await client.mailboxOpen(folder);
            if (mailbox.uidValidity.toString() !== expectedUidValidity) {
                throw safeError(status.CONFLICT, "Mailbox messages changed. Refresh the folder and try again.");
            }
            for (const uid of uids) await assertMessageExists(client, uid);
            const flagOperation = read ? client.messageFlagsAdd : client.messageFlagsRemove;
            const updated = await flagOperation.call(client, uids.join(","), ["\\Seen"], { uid: true });
            if (updated === false) {
                throw safeError(status.BAD_GATEWAY, "Mailbox server could not update the selected messages.");
            }
            return { updated: uids.length, unread: !read };
        });
    }

    async function moveMessage(
        organizationId: string,
        mailboxId: string,
        folder: string,
        uid: number,
        destination: string,
    ) {
        if (!Number.isSafeInteger(uid) || uid < 1) {
            throw safeError(status.BAD_REQUEST, "Message identifier is invalid.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            await assertFolderExists(client, destination);
            await client.mailboxOpen(folder);
            await assertMessageExists(client, uid);
            const moved = await client.messageMove(String(uid), destination, { uid: true });
            if (!moved) throw safeError(status.NOT_FOUND, "Mailbox message could not be moved.");
            return { uid, folder: destination };
        });
    }

    async function deleteMessage(
        organizationId: string,
        mailboxId: string,
        folder: string,
        uid: number,
    ) {
        if (!Number.isSafeInteger(uid) || uid < 1) {
            throw safeError(status.BAD_REQUEST, "Message identifier is invalid.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            const folders = await client.list();
            await client.mailboxOpen(folder);
            await assertMessageExists(client, uid);
            const trash = folders.find((item) =>
                item.specialUse?.toLowerCase() === "\\trash" &&
                item.path.toLowerCase() !== folder.toLowerCase(),
            );

            if (trash) {
                try {
                    const moved = await client.messageMove(String(uid), trash.path, { uid: true });
                    if (moved) return { uid, action: "moved-to-trash" as const, folder: trash.path };
                    throw safeError(status.NOT_IMPLEMENTED, "Mailbox server did not move the message to Trash.");
                } catch (error) {
                    if (error instanceof AppError) throw error;
                    const code = error !== null && typeof error === "object" && "code" in error
                        ? String(error.code).toUpperCase()
                        : "";
                    const message = error !== null && typeof error === "object" && "message" in error
                        ? String(error.message)
                        : "";
                    if (
                        code.includes("NOTSUPPORTED") ||
                        code.includes("NOT_SUPPORTED") ||
                        code.includes("UNSUPPORTED") ||
                        /not supported|unsupported|unknown command/i.test(message)
                    ) {
                        throw safeError(status.NOT_IMPLEMENTED, "Mailbox server does not support moving messages to Trash.");
                    }
                    throw error;
                }
            }

            const deleted = await client.messageDelete(String(uid), { uid: true });
            if (!deleted) throw safeError(status.NOT_FOUND, "Mailbox message could not be deleted.");
            return { uid, action: "deleted" as const, folder };
        });
    }

    return {
        testConnection,
        listFolders,
        appendSentMessage,
        getCounts,
        scanRecentDsnMessages,
        listMessages,
        getMessage,
        getMessageAttachment,
        setMessageRead,
        setMessagesRead,
        moveMessage,
        deleteMessage,
    };
}

export function resolveFolderPath(
    folders: Array<{ path: string; specialUse?: string | null }>,
    folder: "sent",
): string | null {
    const specialUse = folder === "sent" ? "\\Sent" : "";
    const specialFolder = folders.find(
        (item) => item.specialUse?.toLowerCase() === specialUse.toLowerCase(),
    );
    if (specialFolder) return specialFolder.path;

    const fallbacks = ["sent", "inbox.sent", "sent items", "sent messages"];
    return folders.find((item) => fallbacks.includes(item.path.toLowerCase()))?.path ?? null;
}

const prismaMailboxRepository: MailboxRepository = {
    find(organizationId, mailboxId) {
        return prisma.mailbox.findFirst({
            where: { id: mailboxId, organizationId },
            select: mailboxImapSelect,
        });
    },
    countDrafts(organizationId, mailboxId) {
        return prisma.mailboxDraft.count({ where: { organizationId, mailboxId } });
    },
};

const mailboxCredentialCipher = createMailboxCredentialCipher(() => envVars);

export const MailboxImapService = createMailboxImapService({
    repository: prismaMailboxRepository,
    getEnvironment: () => envVars,
    resolveHost: async (host) => resolveMailboxAddresses(host),
    createClient: (options) => new ImapFlow(options),
    decryptCredential: (envelope, context) => mailboxCredentialCipher.decrypt(envelope, context),
    recordVerification: recordMailboxVerification,
});
