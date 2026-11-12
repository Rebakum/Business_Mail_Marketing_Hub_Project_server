import { isIP } from "node:net";
import { createHmac, timingSafeEqual } from "node:crypto";
import { ImapFlow, type ImapFlowOptions } from "imapflow";
import { simpleParser } from "mailparser";
import type { AddressObject } from "mailparser";
import sanitizeHtml from "sanitize-html";
import status from "http-status";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { AppError } from "@/app/errorHelpers/AppError";
import {
    isPublicMailboxAddress,
    parseMailboxAllowedHosts,
    resolvePublicMailboxAddresses,
} from "@/app/lib/mailboxNetwork";
import {
    createMailboxCredentialCipher,
    type NullableMailboxCredentialEnvelope,
} from "@/app/lib/mailboxCredentials";
import {
    validateMailboxConnectionConfig,
    type MailboxConnectionConfig,
} from "@/app/lib/mailboxConfig";
import { prisma } from "@/app/lib/prisma";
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
}

export interface MailboxImapEnvironment {
    MAILHUB_IMAP_ALLOWED_HOSTS?: string;
    MAILHUB_IMAP_CONNECTION_TIMEOUT?: string;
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
}

interface MessageSummary {
    uid: number;
    subject: string;
    from: string;
    to: string;
    receivedAt: Date | null;
    unread: boolean;
    preview: string;
}

interface MailboxCursor {
    version: 1;
    organizationId: string;
    mailboxId: string;
    folder: string;
    uidValidity: string;
    beforeUid: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_PAGE_SIZE = 50;
const PREVIEW_LENGTH = 240;

function safeError(statusCode: number, message: string): AppError {
    return new AppError(statusCode, message);
}

function readTimeout(environment: MailboxImapEnvironment): number {
    const timeout = Number(environment.MAILHUB_IMAP_CONNECTION_TIMEOUT ?? DEFAULT_TIMEOUT_MS);
    if (!Number.isInteger(timeout) || timeout < 1_000 || timeout > 120_000) {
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
    const parts = cursor.split(".");
    if (parts.length !== 2) {
        throw safeError(status.BAD_REQUEST, "Mailbox cursor is invalid or expired.");
    }

    const [encodedPayload, signature] = parts;
    const expected = createHmac("sha256", key).update(encodedPayload).digest();
    let supplied: Buffer;
    let payload: unknown;
    try {
        supplied = Buffer.from(signature, "base64url");
        payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    } catch {
        throw safeError(status.BAD_REQUEST, "Mailbox cursor is invalid or expired.");
    }

    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        throw safeError(status.BAD_REQUEST, "Mailbox cursor is invalid or expired.");
    }

    if (
        payload === null ||
        typeof payload !== "object" ||
        !("version" in payload) ||
        !("organizationId" in payload) ||
        !("mailboxId" in payload) ||
        !("folder" in payload) ||
        !("uidValidity" in payload) ||
        !("beforeUid" in payload) ||
        payload.version !== 1 ||
        typeof payload.organizationId !== "string" ||
        typeof payload.mailboxId !== "string" ||
        typeof payload.folder !== "string" ||
        typeof payload.uidValidity !== "string" ||
        typeof payload.beforeUid !== "number" ||
        !Number.isSafeInteger(payload.beforeUid) ||
        payload.beforeUid < 1
    ) {
        throw safeError(status.BAD_REQUEST, "Mailbox cursor is invalid or expired.");
    }

    return payload as MailboxCursor;
}

function createCursor(payload: MailboxCursor, key: string): string {
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = createHmac("sha256", key).update(encodedPayload).digest("base64url");
    return `${encodedPayload}.${signature}`;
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
    if (
        code.includes("NOTSUPPORTED") ||
        code.includes("NOT_SUPPORTED") ||
        code.includes("UNSUPPORTED") ||
        /not supported|unsupported|unknown command/i.test(message)
    ) {
        throw safeError(status.NOT_IMPLEMENTED, "Mailbox server does not support this operation.");
    }
    throw safeError(status.BAD_GATEWAY, "Mailbox server is unavailable or rejected the request.");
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
        } catch {
            throw safeError(status.CONFLICT, "Mailbox connection configuration is invalid.");
        }
        if (!config.secure) {
            throw safeError(status.CONFLICT, "Mailbox connections must use TLS.");
        }

        const allowedHosts = parseMailboxAllowedHosts(
            dependencies.getEnvironment().MAILHUB_IMAP_ALLOWED_HOSTS,
        );
        if (!allowedHosts.has(config.host.toLowerCase())) {
            throw safeError(status.FORBIDDEN, "Mailbox server host is not allowed.");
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

        return { mailbox, config, credential };
    }

    async function withClient<T>(
        organizationId: string,
        mailboxId: string,
        action: (client: ImapFlow, config: MailboxConnectionConfig) => Promise<T>,
    ): Promise<T> {
        const { config, credential } = await getMailbox(organizationId, mailboxId);
        const timeout = readTimeout(dependencies.getEnvironment());
        let addresses: string[];
        try {
            addresses = await withTimeout(dependencies.resolveHost(config.host), timeout);
        } catch (error) {
            if (error instanceof AppError) throw error;
            if (
                error !== null &&
                typeof error === "object" &&
                "code" in error &&
                String(error.code).toUpperCase().includes("TIMEOUT")
            ) {
                throw safeError(status.GATEWAY_TIMEOUT, "Mailbox server connection timed out.");
            }
            throw safeError(status.BAD_GATEWAY, "Mailbox server host could not be resolved.");
        }
        if (addresses.length === 0 || addresses.some((address) => !isPublicMailboxAddress(address))) {
            throw safeError(status.FORBIDDEN, "Mailbox server host is not allowed.");
        }

        let client: ImapFlow;
        try {
            client = dependencies.createClient({
                host: addresses[0],
                servername: isIP(config.host) ? undefined : config.host,
                port: config.port,
                secure: true,
                doSTARTTLS: true,
                auth: { user: config.username, pass: credential },
                connectionTimeout: timeout,
                greetingTimeout: timeout,
                socketTimeout: timeout,
                maxLiteralSize: MAX_SOURCE_BYTES,
                maxResponseSize: MAX_SOURCE_BYTES + 64 * 1024,
                logger: false,
            });
        } catch {
            throw safeError(status.BAD_GATEWAY, "Mailbox server connection could not be started.");
        }

        let connected = false;
        try {
            await client.connect();
            connected = true;
            return await action(client, config);
        } catch (error) {
            return normalizeError(error);
        } finally {
            if (!connected) {
                client.close();
            } else {
                try {
                    await client.logout();
                } catch {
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

    async function assertFolderExists(client: ImapFlow, folder: string): Promise<void> {
        const folders = await client.list();
        const exists = folders.some((item) =>
            item.path === folder ||
            (folder.toUpperCase() === "INBOX" && item.path.toUpperCase() === "INBOX"),
        );
        if (!exists) throw safeError(status.NOT_FOUND, "Mailbox folder not found.");
    }

    async function testConnection(organizationId: string, mailboxId: string): Promise<{ connected: true }> {
        await withClient(organizationId, mailboxId, async () => ({ connected: true as const }));
        return { connected: true };
    }

    async function listMessages(
        organizationId: string,
        mailboxId: string,
        folder: string,
        limit: number,
        cursor?: string,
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
            parsedCursor.folder !== folder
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

            const result = await client.search({ all: true }, { uid: true });
            const allUids = Array.isArray(result) ? result : [];
            const candidates = allUids
                .filter((uid) => Number.isSafeInteger(uid) && uid > 0)
                .filter((uid) => !parsedCursor || uid < parsedCursor.beforeUid)
                .sort((left, right) => right - left);
            const pageUids = candidates.slice(0, limit + 1);
            const hasMore = pageUids.length > limit;
            const selectedUids = pageUids.slice(0, limit);
            const messages: MessageSummary[] = [];

            for (const uid of selectedUids) {
                const fetched = await client.fetchOne(
                    String(uid),
                    { uid: true, envelope: true, flags: true, internalDate: true, source: true },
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
                }, cursorKey)
                : null;

            return { messages, nextCursor, uidValidity };
        });
    }

    async function getMessage(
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
            await client.mailboxOpen(folder, { readOnly: true });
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
    ) {
        if (!Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(attachmentIndex) || attachmentIndex < 0) {
            throw safeError(status.BAD_REQUEST, "Attachment identifier is invalid.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            await client.mailboxOpen(folder, { readOnly: true });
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
    ) {
        if (!Number.isSafeInteger(uid) || uid < 1) {
            throw safeError(status.BAD_REQUEST, "Message identifier is invalid.");
        }

        return withClient(organizationId, mailboxId, async (client) => {
            await assertFolderExists(client, folder);
            await client.mailboxOpen(folder);
            await assertMessageExists(client, uid);
            if (read) {
                await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
            } else {
                await client.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true });
            }
            return { uid, unread: !read };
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
        listMessages,
        getMessage,
        getMessageAttachment,
        setMessageRead,
        moveMessage,
        deleteMessage,
    };
}

const prismaMailboxRepository: MailboxRepository = {
    find(organizationId, mailboxId) {
        return prisma.mailbox.findFirst({
            where: { id: mailboxId, organizationId },
            select: mailboxImapSelect,
        });
    },
};

const mailboxCredentialCipher = createMailboxCredentialCipher();

export const MailboxImapService = createMailboxImapService({
    repository: prismaMailboxRepository,
    getEnvironment: () => process.env,
    resolveHost: async (host) => resolvePublicMailboxAddresses(host),
    createClient: (options) => new ImapFlow(options),
    decryptCredential: (envelope, context) => mailboxCredentialCipher.decrypt(envelope, context),
});
