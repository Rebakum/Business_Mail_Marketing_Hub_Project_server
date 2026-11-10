import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImapFlow, ImapFlowOptions } from "imapflow";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createMailboxImapService } from "../src/app/module/mailHub/mailbox.imap.service";

const organizationId = "00000000-0000-4000-8000-000000000001";
const otherOrganizationId = "00000000-0000-4000-8000-000000000002";
const mailboxId = "00000000-0000-4000-8000-000000000003";
const cursorKey = "cursor-test-secret-with-at-least-32-bytes";
const source = Buffer.from(
    "From: Sender <sender@example.invalid>\r\n" +
    "To: Recipient <recipient@example.invalid>\r\n" +
    "Subject: Test message\r\n" +
    "Date: Tue, 10 Nov 2026 10:00:00 +0000\r\n" +
    "Content-Type: text/html; charset=utf-8\r\n\r\n" +
    "<p>Hello <script>alert('unsafe')</script>mailbox</p>",
);

function createFixture(options: {
    uids?: number[];
    uidValidity?: bigint;
    organizationExists?: boolean;
    host?: string;
    resolvedAddresses?: string[];
    connectError?: unknown;
} = {}) {
    const calls: {
        scopedIds: Array<[string, string]>;
        fetchedUids: number[];
        clientOptions?: ImapFlowOptions;
        closed: number;
        loggedOut: number;
    } = {
        scopedIds: [],
        fetchedUids: [],
        closed: 0,
        loggedOut: 0,
    };

    const mailbox = {
        id: mailboxId,
        organizationId,
        connectionConfig: {
            host: options.host ?? "imap.example.invalid",
            port: 993,
            secure: true,
            username: "test@example.invalid",
        },
        credentialCiphertext: Buffer.from("encrypted"),
        credentialNonce: Buffer.alloc(12),
        credentialAuthTag: Buffer.alloc(16),
        credentialKeyVersion: "v1",
    };

    const client = {
        async connect() {
            if (options.connectError) throw options.connectError;
        },
        async logout() {
            calls.loggedOut += 1;
        },
        close() {
            calls.closed += 1;
        },
        async list() {
            return [{ path: "INBOX", delimiter: "/", specialUse: "\\Inbox" }];
        },
        async mailboxOpen() {
            return { uidValidity: options.uidValidity ?? 10n, exists: options.uids?.length ?? 0 };
        },
        async search() {
            return options.uids ?? [];
        },
        async fetchOne(sequence: string) {
            const uid = Number(sequence);
            calls.fetchedUids.push(uid);
            if (!(options.uids ?? []).includes(uid)) return false;
            return {
                uid,
                source,
                flags: new Set<string>(),
                internalDate: new Date("2026-11-10T10:00:00.000Z"),
                envelope: {},
            };
        },
    } as unknown as ImapFlow;

    const service = createMailboxImapService({
        repository: {
            async find(organization, requestedMailboxId) {
                calls.scopedIds.push([organization, requestedMailboxId]);
                return options.organizationExists === false ||
                    organization !== organizationId ||
                    requestedMailboxId !== mailboxId
                    ? null
                    : mailbox;
            },
        },
        getEnvironment: () => ({
            MAILHUB_IMAP_ALLOWED_HOSTS: "imap.example.invalid",
            MAILHUB_IMAP_CONNECTION_TIMEOUT: "30000",
            MAILHUB_CURSOR_SIGNING_KEY: cursorKey,
        }),
        resolveHost: async () => options.resolvedAddresses ?? ["93.184.216.34"],
        createClient: (clientOptions) => {
            calls.clientOptions = clientOptions;
            return client;
        },
        decryptCredential: () => "synthetic-imap-password",
    });

    return { service, calls };
}

test("IMAP connection uses TLS, pinned public DNS, and always cleans up", async () => {
    const { service, calls } = createFixture();

    assert.deepEqual(await service.testConnection(organizationId, mailboxId), { connected: true });
    assert.equal(calls.clientOptions?.host, "93.184.216.34");
    assert.equal(calls.clientOptions?.servername, "imap.example.invalid");
    assert.equal(calls.clientOptions?.secure, true);
    assert.equal(calls.clientOptions?.logger, false);
    assert.equal(calls.loggedOut, 1);
    assert.equal(calls.closed, 0);
});

test("organization-scoped lookup rejects cross-organization mailbox access", async () => {
    const { service, calls } = createFixture();

    await assert.rejects(
        () => service.testConnection(otherOrganizationId, mailboxId),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    assert.deepEqual(calls.scopedIds, [[otherOrganizationId, mailboxId]]);
    assert.equal(calls.clientOptions, undefined);
});

test("authentication errors are sanitized and failed connections are closed", async () => {
    const password = "secret-must-not-leak";
    const error = Object.assign(new Error(password), { code: "AUTHENTICATIONFAILED" });
    const { service, calls } = createFixture({ connectError: error });

    await assert.rejects(
        () => service.testConnection(organizationId, mailboxId),
        (caught: unknown) => {
            assert.ok(caught instanceof AppError);
            assert.match(caught.message, /authentication failed/i);
            assert.doesNotMatch(caught.message, new RegExp(password));
            return true;
        },
    );
    assert.equal(calls.closed, 1);
});

test("connection timeouts return a safe timeout error", async () => {
    const { service } = createFixture({
        connectError: Object.assign(new Error("secret-bearing internal details"), { code: "CONNECT_TIMEOUT" }),
    });

    await assert.rejects(
        () => service.testConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError && error.statusCode === 504 &&
            !error.message.includes("secret-bearing"),
    );
});

test("private DNS results and hosts outside the exact allowlist are rejected", async () => {
    const privateAddress = createFixture({ resolvedAddresses: ["127.0.0.1"] });

    await assert.rejects(
        () => privateAddress.service.testConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError && error.statusCode === 403,
    );

    const notAllowed = createFixture({ host: "other.example.invalid" });
    await assert.rejects(
        () => notAllowed.service.testConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError && error.statusCode === 403,
    );
});

test("folder listing and message details stay read-only and sanitize HTML", async () => {
    const { service } = createFixture({ uids: [3] });

    assert.deepEqual(await service.listFolders(organizationId, mailboxId), [
        { path: "INBOX", delimiter: "/", specialUse: "\\Inbox" },
    ]);

    const message = await service.getMessage(organizationId, mailboxId, "INBOX", 3);
    assert.equal(message.subject, "Test message");
    assert.equal(message.from, '"Sender" <sender@example.invalid>');
    assert.equal(message.to, '"Recipient" <recipient@example.invalid>');
    assert.match(message.text, /Hello/);
    assert.doesNotMatch(message.html, /<script/i);
    assert.doesNotMatch(JSON.stringify(message), /synthetic-imap-password|credentialCiphertext/);
});

test("UID pagination is stable, signed, and rejects invalid or stale cursors", async () => {
    const { service, calls } = createFixture({ uids: [1, 2, 3] });
    const first = await service.listMessages(organizationId, mailboxId, "INBOX", 2);

    assert.deepEqual(first.messages.map(({ uid }) => uid), [3, 2]);
    assert.equal(first.uidValidity, "10");
    assert.equal(typeof first.nextCursor, "string");

    const second = await service.listMessages(
        organizationId,
        mailboxId,
        "INBOX",
        2,
        first.nextCursor ?? undefined,
    );
    assert.deepEqual(second.messages.map(({ uid }) => uid), [1]);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(calls.fetchedUids, [3, 2, 1]);

    await assert.rejects(
        () => service.listMessages(organizationId, mailboxId, "INBOX", 2, "forged.cursor"),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );

    const stale = createFixture({ uids: [1, 2, 3], uidValidity: 11n });
    await assert.rejects(
        () => stale.service.listMessages(
            organizationId,
            mailboxId,
            "INBOX",
            2,
            first.nextCursor ?? undefined,
        ),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );
});

test("empty folders return no messages and unsupported folders are rejected", async () => {
    const { service } = createFixture();
    const empty = await service.listMessages(organizationId, mailboxId, "INBOX", 25);
    assert.deepEqual(empty.messages, []);
    assert.equal(empty.nextCursor, null);

    await assert.rejects(
        () => service.listMessages(organizationId, mailboxId, "Unknown", 25),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
});
