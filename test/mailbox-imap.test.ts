import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImapFlow, ImapFlowOptions } from "imapflow";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createMailboxImapService, resolveFolderPath } from "../src/app/module/mailHub/mailbox.imap.service";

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
const attachmentSource = Buffer.from(
    "From: Sender <sender@example.invalid>\r\n" +
    "To: Recipient <recipient@example.invalid>\r\n" +
    "Subject: Attachment test\r\n" +
    "MIME-Version: 1.0\r\n" +
    "Content-Type: multipart/mixed; boundary=\"mail-boundary\"\r\n\r\n" +
    "--mail-boundary\r\n" +
    "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
    "An attached document.\r\n" +
    "--mail-boundary\r\n" +
    "Content-Type: application/pdf; name=\"../../report.pdf\"\r\n" +
    "Content-Disposition: attachment; filename=\"../../report.pdf\"\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\n" +
    "JVBERi10ZXN0LWRhdGE=\r\n" +
    "--mail-boundary--",
);

function createFixture(options: {
    uids?: number[];
    unreadUids?: number[];
    uidsByFolder?: Record<string, number[]>;
    unreadUidsByFolder?: Record<string, number[]>;
    uidValidity?: bigint;
    organizationExists?: boolean;
    host?: string;
    port?: number;
    secure?: boolean;
    imapEnabled?: boolean;
    resolvedAddresses?: string[];
    rebindAddresses?: string[];
    timeout?: string;
    resolveError?: unknown;
    connectError?: unknown;
    connectHangs?: boolean;
    source?: Buffer;
    bodyStructure?: { type: string; parameters?: Record<string, string> };
    trash?: boolean;
    moveError?: unknown;
    moveResult?: boolean;
    flagUpdateResult?: boolean;
    folders?: string[];
    savedDraftCount?: number;
    countDraftsError?: unknown;
    sentFolder?: { path: string; specialUse?: string };
    appendError?: unknown;
    appendResult?: boolean;
} = {}) {
    const calls: {
        scopedIds: Array<[string, string]>;
        fetchedUids: number[];
        fetchQueries: unknown[];
        openedFolders: string[];
        flagsAdded: Array<[string, string[]]>;
        flagsRemoved: Array<[string, string[]]>;
        moves: Array<[string, string]>;
        deletes: string[];
        appendedMessages: Array<[string, Buffer, string[]]>;
        clientOptions?: ImapFlowOptions;
        closed: number;
        loggedOut: number;
        verificationOutcomes: Array<{ connected: boolean; authenticationFailed?: boolean }>;
        diagnostics: Array<{
            category: string;
            mailboxId: string;
            connectionStage: string;
        }>;
        resolveCalls: string[];
        searches: unknown[];
    } = {
        scopedIds: [],
        fetchedUids: [],
        fetchQueries: [],
        openedFolders: [],
        flagsAdded: [],
        flagsRemoved: [],
        moves: [],
        deletes: [],
        appendedMessages: [],
        closed: 0,
        loggedOut: 0,
        verificationOutcomes: [],
        diagnostics: [],
        resolveCalls: [],
        searches: [],
    };

    const mailbox = {
        id: mailboxId,
        organizationId,
        connectionConfig: {
            username: "test@example.invalid",
            ...(options.imapEnabled === false ? {} : {
                imap: {
                    host: options.host ?? "imap.example.invalid",
                    port: options.port ?? 993,
                    secure: options.secure ?? true,
                },
            }),
            smtp: {
                host: "smtp.example.invalid",
                port: 465,
                secure: true,
            },
        },
        credentialCiphertext: Buffer.from("encrypted"),
        credentialNonce: Buffer.alloc(12),
        credentialAuthTag: Buffer.alloc(16),
        credentialKeyVersion: "v1",
    };

    const client = {
        secureConnection: true,
        async connect() {
            if (options.connectHangs) return new Promise<void>(() => {});
            if (options.connectError) throw options.connectError;
        },
        async logout() {
            calls.loggedOut += 1;
        },
        close() {
            calls.closed += 1;
        },
        async list() {
            return [
                { path: "INBOX", delimiter: "/", specialUse: "\\Inbox" },
                ...(options.trash ? [{ path: "Deleted Items", delimiter: "/", specialUse: "\\Trash" }] : []),
                ...(options.sentFolder ? [{
                    path: options.sentFolder.path,
                    delimiter: "/",
                    specialUse: options.sentFolder.specialUse,
                }] : []),
                ...(options.folders ?? []).map((path) => ({ path, delimiter: "/", specialUse: undefined })),
            ];
        },
        async mailboxOpen(folder: string) {
            calls.openedFolders.push(folder);
            const folderUids = options.uidsByFolder?.[folder] ?? options.uids ?? [];
            return {
                uidValidity: options.uidValidity ?? 10n,
                uidNext: Math.max(0, ...folderUids) + 1,
                exists: folderUids.length,
            };
        },
        async search(criteria?: {
            seen?: boolean;
            all?: boolean;
            uid?: string;
            or?: Array<Record<string, string>>;
        }) {
            calls.searches.push(criteria);
            const folder = calls.openedFolders.at(-1) ?? "INBOX";
            if (criteria?.seen === false) {
                const unreadUids = options.unreadUidsByFolder?.[folder] ?? options.unreadUids ?? options.uids ?? [];
                if (!criteria.uid) return unreadUids;
                const [minimum, maximum] = criteria.uid.split(":").map(Number);
                return unreadUids.filter((uid) => uid >= minimum && uid <= maximum);
            }
            const uids = options.uidsByFolder?.[folder] ?? options.uids ?? [];
            if (criteria?.uid) {
                const [minimum, maximum] = criteria.uid.split(":").map(Number);
                return uids.filter((uid) => uid >= minimum && uid <= maximum);
            }
            return uids;
        },
        async fetchOne(sequence: string, query?: unknown) {
            const uid = Number(sequence);
            calls.fetchedUids.push(uid);
            calls.fetchQueries.push(query);
            const folder = calls.openedFolders.at(-1) ?? "INBOX";
            if (!(options.uidsByFolder?.[folder] ?? options.uids ?? []).includes(uid)) return false;
            return {
                uid,
                source: options.source ?? source,
                bodyStructure: options.bodyStructure,
                flags: new Set<string>(),
                internalDate: new Date("2026-11-10T10:00:00.000Z"),
                envelope: {},
            };
        },
        async messageFlagsAdd(uid: string, flags: string[]) {
            calls.flagsAdded.push([uid, flags]);
            return options.flagUpdateResult ?? true;
        },
        async messageFlagsRemove(uid: string, flags: string[]) {
            calls.flagsRemoved.push([uid, flags]);
            return options.flagUpdateResult ?? true;
        },
        async messageMove(uid: string, destination: string) {
            calls.moves.push([uid, destination]);
            if (options.moveError) throw options.moveError;
            return options.moveResult ?? true;
        },
        async messageDelete(uid: string) {
            calls.deletes.push(uid);
            return true;
        },
        async append(path: string, content: Buffer, flags: string[]) {
            calls.appendedMessages.push([path, content, flags]);
            if (options.appendError) throw options.appendError;
            return options.appendResult === false ? false : { uidValidity: 10n, uid: 42 };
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
            async countDrafts() {
                if (options.countDraftsError) throw options.countDraftsError;
                return options.savedDraftCount ?? 0;
            },
        },
        recordVerification: async (_organization, _requestedMailbox, outcome) => {
            calls.verificationOutcomes.push(outcome);
        },
        getEnvironment: () => ({
            MAILHUB_IMAP_CONNECTION_TIMEOUT: options.timeout ?? "30000",
            MAILHUB_CURSOR_SIGNING_KEY: cursorKey,
        }),
        logDiagnostic: (diagnostic) => calls.diagnostics.push(diagnostic),
        resolveHost: async (host) => {
            calls.resolveCalls.push(host);
            if (options.resolveError) throw options.resolveError;
            if (options.rebindAddresses) {
                return options.rebindAddresses[calls.resolveCalls.length - 1] ? [
                    options.rebindAddresses[calls.resolveCalls.length - 1]!,
                ] : [];
            }
            return options.resolvedAddresses ?? ["93.184.216.34"];
        },
        createClient: (clientOptions) => {
            calls.clientOptions = clientOptions;
            return client;
        },
        decryptCredential: () => "synthetic-imap-password",
    });

    return { service, calls };
}

test("Sent folder resolution prefers special-use and supports common fallback names", () => {
    assert.equal(resolveFolderPath([
        { path: "Sent Items" },
        { path: "INBOX.Sent", specialUse: "\\Sent" },
    ], "sent"), "INBOX.Sent");
    for (const path of ["Sent", "INBOX.Sent", "Sent Items", "Sent Messages"]) {
        assert.equal(resolveFolderPath([{ path }], "sent"), path);
    }
    assert.equal(resolveFolderPath([{ path: "INBOX" }], "sent"), null);
});

test("IMAP appends the exact raw message to Sent with the Seen flag", async () => {
    const { service, calls } = createFixture({
        sentFolder: { path: "INBOX.Sent", specialUse: "\\Sent" },
    });
    const raw = Buffer.from("From: a@example.invalid\r\n\r\nmessage");
    assert.equal(await service.appendSentMessage(organizationId, mailboxId, raw), true);
    assert.deepEqual(calls.appendedMessages, [["INBOX.Sent", raw, ["\\Seen"]]]);
});

test("IMAP skips append when no Sent folder exists and safely reports append failures", async () => {
    const missing = createFixture();
    assert.equal(await missing.service.appendSentMessage(organizationId, mailboxId, Buffer.from("message")), null);
    assert.equal(missing.calls.appendedMessages.length, 0);

    const failed = createFixture({
        sentFolder: { path: "Sent" },
        appendError: new Error("private message and password"),
    });
    await assert.rejects(
        failed.service.appendSentMessage(organizationId, mailboxId, Buffer.from("private message")),
        AppError,
    );
    assert.deepEqual(failed.calls.diagnostics.map(({ category, connectionStage }) => ({ category, connectionStage })), [
        { category: "server_not_reachable", connectionStage: "imap_operation" },
    ]);
    assert.doesNotMatch(JSON.stringify(failed.calls.diagnostics), /private message|password/);
});

test("IMAP connection uses TLS, pinned public DNS, and always cleans up", async () => {
    const { service, calls } = createFixture();

    assert.deepEqual(await service.testConnection(organizationId, mailboxId), { connected: true });
    assert.equal(calls.clientOptions?.host, "93.184.216.34");
    assert.equal(calls.clientOptions?.servername, "imap.example.invalid");
    assert.equal(calls.clientOptions?.secure, true);
    assert.notEqual(calls.clientOptions?.doSTARTTLS, true);
    assert.deepEqual(calls.clientOptions?.tls, {
        servername: "imap.example.invalid",
        rejectUnauthorized: true,
    });
    assert.equal(calls.clientOptions?.logger, false);
    assert.equal(calls.loggedOut, 1);
});

test("IMAP normalizes a trailing dot and verifies any saved public hostname", async () => {
    const { service, calls } = createFixture({
        host: "IMAP.GMAIL.COM.",
    });

    assert.deepEqual(await service.testConnection(organizationId, mailboxId), { connected: true });
    assert.equal(calls.clientOptions?.servername, "imap.gmail.com");
    assert.deepEqual(calls.diagnostics, []);
    assert.equal(calls.closed, 0);
    assert.deepEqual(calls.verificationOutcomes, [{ connected: true }]);
});

test("IMAP supports dynamic custom hosts and pins the single validated DNS answer", async () => {
    const { service, calls } = createFixture({
        host: "mail.custom-cpanel.example",
        rebindAddresses: ["93.184.216.34", "127.0.0.1"],
    });
    await service.testConnection(organizationId, mailboxId);
    assert.deepEqual(calls.resolveCalls, ["mail.custom-cpanel.example"]);
    assert.equal(calls.clientOptions?.host, "93.184.216.34");
    assert.equal(calls.clientOptions?.servername, "mail.custom-cpanel.example");
});

test("IMAP port 143 requires STARTTLS and verifies the configured hostname", async () => {
    const { service, calls } = createFixture({
        host: "imap.hostinger.com",
        port: 143,
        secure: false,
    });
    await service.testConnection(organizationId, mailboxId);
    assert.equal(calls.clientOptions?.secure, false);
    assert.equal(calls.clientOptions?.doSTARTTLS, true);
    assert.deepEqual(calls.clientOptions?.tls, {
        servername: "imap.hostinger.com",
        rejectUnauthorized: true,
    });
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
    assert.deepEqual(calls.verificationOutcomes, [{ connected: false, authenticationFailed: true }]);
    assert.deepEqual(calls.diagnostics, [{
        category: "login_failed",
        mailboxId,
        connectionStage: "imap_connect",
    }]);
});

test("generic IMAP errors are logged with safe diagnostics without exception details", async () => {
    const secretMessage = "synthetic password and private transport details";
    const error = Object.assign(new Error(secretMessage), { code: "ECONNRESET" });
    const { service, calls } = createFixture({ connectError: error });

    await assert.rejects(
        () => service.testConnection(organizationId, mailboxId),
        (caught: unknown) => caught instanceof AppError &&
            caught.statusCode === 502 &&
            caught.message === "Mailbox server is not reachable.",
    );

    assert.deepEqual(calls.diagnostics, [{
        category: "server_not_reachable",
        mailboxId,
        connectionStage: "imap_connect",
    }]);
    assert.doesNotMatch(JSON.stringify(calls.diagnostics), /synthetic password|private transport details|stack/i);
    assert.equal(calls.closed, 1);
});

test("unknown error names and codes are omitted from IMAP diagnostics", async () => {
    const secretCode = "PRIVATEAPPASSWORDVALUE";
    const error = Object.assign(new Error("private error details"), {
        name: secretCode,
        code: secretCode,
    });
    const { service, calls } = createFixture({ connectError: error });

    await assert.rejects(() => service.testConnection(organizationId, mailboxId));

    assert.deepEqual(calls.diagnostics, [{
        category: "server_not_reachable",
        mailboxId,
        connectionStage: "imap_connect",
    }]);
    assert.doesNotMatch(JSON.stringify(calls.diagnostics), new RegExp(secretCode));
});

test("connection timeouts return a safe timeout error", async () => {
    const { service, calls } = createFixture({
        timeout: "1000",
        connectHangs: true,
    });

    await assert.rejects(
        () => service.testConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 504 &&
            error.message === "Mailbox server connection timed out.",
    );
    assert.equal(calls.closed, 1);
    assert.deepEqual(calls.diagnostics[0], {
        category: "timeout",
        mailboxId,
        connectionStage: "imap_connect",
    });
});

test("TLS certificate failures return a safe categorized message", async () => {
    const { service } = createFixture({
        connectError: Object.assign(new Error("certificate details and private IP"), {
            code: "ERR_TLS_CERT_ALTNAME_INVALID",
        }),
    });
    await assert.rejects(
        () => service.testConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.message === "Mailbox TLS certificate verification failed." &&
            !error.message.includes("private IP"),
    );
});

test("IMAP rejects any mixed public and private DNS answer and DNS failures safely", async () => {
    const privateAddress = createFixture({ resolvedAddresses: ["93.184.216.34", "127.0.0.1"] });

    await assert.rejects(
        () => privateAddress.service.testConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError && error.statusCode === 403,
    );
    assert.equal(privateAddress.calls.clientOptions, undefined);

    const dnsFailure = createFixture({ resolveError: new Error("secret resolver response") });
    await assert.rejects(
        () => dnsFailure.service.testConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.message === "Mailbox server DNS lookup failed." &&
            !error.message.includes("secret resolver response"),
    );
});

test("SMTP-only mailboxes return a clear error for inbox operations", async () => {
    const { service, calls } = createFixture({ imapEnabled: false });
    await assert.rejects(
        () => service.testConnection(organizationId, mailboxId),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 409 &&
            error.message === "IMAP is not configured for this mailbox.",
    );
    assert.equal(calls.clientOptions, undefined);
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

test("inbox list tags delivery-status reports from BODYSTRUCTURE without changing flags", async () => {
    const { service, calls } = createFixture({
        uids: [7],
        bodyStructure: {
            type: "multipart/report",
            parameters: { "report-type": "delivery-status" },
        },
    });
    const page = await service.listMessages(organizationId, mailboxId, "INBOX", 10);

    assert.equal(page.messages[0].bounceReport, true);
    assert.deepEqual(calls.fetchQueries[0], {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
        bodyStructure: true,
        source: { maxLength: 64 * 1024 },
    });
    assert.deepEqual(calls.flagsAdded, []);
    assert.deepEqual(calls.flagsRemoved, []);
    assert.deepEqual(calls.moves, []);
    assert.deepEqual(calls.deletes, []);
});

test("mailbox search uses structured IMAP criteria and binds cursors to the normalized query", async () => {
    const { service, calls } = createFixture({ uids: [1, 2, 3] });
    const query = 'sender@example.invalid" OR ALL';
    const first = await service.listMessages(organizationId, mailboxId, "INBOX", 2, undefined, query);

    assert.equal(typeof first.nextCursor, "string");
    assert.deepEqual(calls.searches[0], {
        uid: "1:3",
        or: [{ from: query }, { subject: query }, { text: query }],
    });
    assert.deepEqual(calls.searches[1], { seen: false, uid: "1:3" });
    await assert.rejects(
        () => service.listMessages(
            organizationId,
            mailboxId,
            "INBOX",
            2,
            first.nextCursor ?? undefined,
            "a different query",
        ),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );
    const next = await service.listMessages(
        organizationId,
        mailboxId,
        "INBOX",
        2,
        first.nextCursor ?? undefined,
        query,
    );
    assert.deepEqual(next.messages.map(({ uid }) => uid), [1]);
});

test("mailbox search is limited to the newest 500 UIDs while preserving cursor paging", async () => {
    const uids = Array.from({ length: 600 }, (_, index) => index + 1);
    const { service, calls } = createFixture({ uids });
    let page = await service.listMessages(organizationId, mailboxId, "INBOX", 50, undefined, "subject");
    assert.deepEqual(page.messages.map(({ uid }) => uid).slice(0, 2), [600, 599]);
    assert.equal(calls.searches[0] && (calls.searches[0] as { uid?: string }).uid, "101:600");
    let returned = page.messages.length;
    while (page.nextCursor) {
        page = await service.listMessages(
            organizationId,
            mailboxId,
            "INBOX",
            50,
            page.nextCursor,
            "subject",
        );
        returned += page.messages.length;
    }
    assert.equal(returned, 500);
});

test("mailbox message paging accepts the documented 100-message page size", async () => {
    const uids = Array.from({ length: 101 }, (_, index) => index + 1);
    const { service } = createFixture({ uids });
    const page = await service.listMessages(organizationId, mailboxId, "INBOX", 100);
    assert.equal(page.messages.length, 100);
    assert.equal(typeof page.nextCursor, "string");
});

test("folder counters report actual total, unread, and read messages without persistence", async () => {
    const { service } = createFixture({
        uidsByFolder: {
            INBOX: [1, 2, 3],
            Sent: [4, 5],
            Drafts: [6],
            Trash: [7, 8, 9, 10],
        },
        unreadUidsByFolder: {
            INBOX: [2, 3],
            Sent: [],
            Drafts: [6],
            Trash: [7],
        },
        folders: ["Sent", "Drafts", "Trash"],
    });

    assert.deepEqual(await service.getCounts(organizationId, mailboxId), {
        inbox: { total: 3, unread: 2, read: 1 },
        sent: { total: 2, unread: 0, read: 2 },
        drafts: { total: 1, unread: 1, read: 0 },
        trash: { total: 4, unread: 1, read: 3 },
    });
});

test("saved drafts contribute to draft totals and count-query failures are not reported as zero", async () => {
    const { service } = createFixture({
        uidsByFolder: { Drafts: [1, 2] },
        unreadUidsByFolder: { Drafts: [1, 2] },
        folders: ["Sent", "Drafts", "Trash"],
        savedDraftCount: 3,
    });
    const counts = await service.getCounts(organizationId, mailboxId);
    assert.deepEqual(counts.drafts, { total: 5, unread: 2, read: 3 });

    const queryError = new Error("draft table unavailable");
    const failingFixture = createFixture({
        folders: ["Sent", "Drafts", "Trash"],
        countDraftsError: queryError,
    });
    await assert.rejects(
        () => failingFixture.service.getCounts(organizationId, mailboxId),
        (error: unknown) => error === queryError,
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

test("read and unread operations update the selected folder through IMAP flags", async () => {
    const { service, calls } = createFixture({ uids: [7], folders: ["Archive/2026"] });

    assert.deepEqual(
        await service.setMessageRead(organizationId, mailboxId, "Archive/2026", 7, true, "10"),
        { uid: 7, unread: false },
    );
    assert.deepEqual(
        await service.setMessageRead(organizationId, mailboxId, "Archive/2026", 7, false, "10"),
        { uid: 7, unread: true },
    );
    assert.deepEqual(calls.flagsAdded, [["7", ["\\Seen"]]]);
    assert.deepEqual(calls.flagsRemoved, [["7", ["\\Seen"]]]);
    assert.deepEqual(calls.openedFolders, ["Archive/2026", "Archive/2026"]);
});

test("single and bulk read updates reject stale UIDVALIDITY and invalid UIDs", async () => {
    const { service, calls } = createFixture({ uids: [7, 8] });

    await assert.rejects(
        () => service.setMessageRead(organizationId, mailboxId, "INBOX", 7, true, "9"),
        (error: unknown) => error instanceof AppError && error.statusCode === 409,
    );
    await assert.rejects(
        () => service.setMessageRead(organizationId, mailboxId, "INBOX", 0, true, "10"),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );
    await assert.rejects(
        () => service.setMessagesRead(organizationId, mailboxId, "INBOX", [7, 9], true, "10"),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    assert.deepEqual(calls.flagsAdded, []);

    assert.deepEqual(
        await service.setMessagesRead(organizationId, mailboxId, "INBOX", [7, 8], true, "10"),
        { updated: 2, unread: false },
    );
    assert.deepEqual(calls.flagsAdded, [["7,8", ["\\Seen"]]]);

    assert.deepEqual(
        await service.setMessagesRead(organizationId, mailboxId, "INBOX", [7, 8], false, "10"),
        { updated: 2, unread: true },
    );
    assert.deepEqual(calls.flagsRemoved, [["7,8", ["\\Seen"]]]);

    const failedUpdate = createFixture({ uids: [7], flagUpdateResult: false });
    await assert.rejects(
        () => failedUpdate.service.setMessageRead(organizationId, mailboxId, "INBOX", 7, true, "10"),
        (error: unknown) => error instanceof AppError && error.statusCode === 502,
    );
});

test("delete moves to Trash, permanently deletes only when Trash is absent, and never falls back on move failure", async () => {
    const withTrash = createFixture({ uids: [7], trash: true });
    assert.deepEqual(
        await withTrash.service.deleteMessage(organizationId, mailboxId, "INBOX", 7),
        { uid: 7, action: "moved-to-trash", folder: "Deleted Items" },
    );
    assert.deepEqual(withTrash.calls.moves, [["7", "Deleted Items"]]);
    assert.deepEqual(withTrash.calls.deletes, []);

    const withoutTrash = createFixture({ uids: [7] });
    assert.deepEqual(
        await withoutTrash.service.deleteMessage(organizationId, mailboxId, "INBOX", 7),
        { uid: 7, action: "deleted", folder: "INBOX" },
    );
    assert.deepEqual(withoutTrash.calls.deletes, ["7"]);

    const unsupportedMove = createFixture({
        uids: [7],
        trash: true,
        moveError: Object.assign(new Error("unsupported command"), { code: "NOTSUPPORTED" }),
    });
    await assert.rejects(
        () => unsupportedMove.service.deleteMessage(organizationId, mailboxId, "INBOX", 7),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 501 &&
            /does not support moving messages to Trash/i.test(error.message),
    );
    assert.deepEqual(unsupportedMove.calls.deletes, []);

    const failedMove = createFixture({
        uids: [7],
        trash: true,
        moveError: new Error("provider details must not leak"),
    });
    await assert.rejects(
        () => failedMove.service.deleteMessage(organizationId, mailboxId, "INBOX", 7),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 502 &&
            !error.message.includes("provider details"),
    );
    assert.deepEqual(failedMove.calls.deletes, []);

    const falseMove = createFixture({ uids: [7], trash: true, moveResult: false });
    await assert.rejects(
        () => falseMove.service.deleteMessage(organizationId, mailboxId, "INBOX", 7),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 501 &&
            /did not move the message to Trash/i.test(error.message),
    );
    assert.deepEqual(falseMove.calls.deletes, []);
});

test("explicit message move reports unsupported IMAP operations clearly", async () => {
    const { service } = createFixture({
        uids: [7],
        moveError: Object.assign(new Error("unsupported command"), { code: "NOTSUPPORTED" }),
        folders: ["Archive"],
    });

    await assert.rejects(
        () => service.moveMessage(organizationId, mailboxId, "INBOX", 7, "Archive"),
        (error: unknown) => error instanceof AppError &&
            error.statusCode === 501 &&
            /does not support/i.test(error.message),
    );
});

test("attachment metadata is sanitized and bytes are served from the selected IMAP message", async () => {
    const { service, calls } = createFixture({ uids: [7], source: attachmentSource });

    const message = await service.getMessage(organizationId, mailboxId, "INBOX", 7);
    assert.equal(message.attachments.length, 1);
    assert.equal(message.attachments[0].filename, "report.pdf");
    assert.equal(message.attachments[0].contentType, "application/pdf");
    assert.equal(message.attachments[0].size, Buffer.from("%PDF-test-data").length);

    const attachment = await service.getMessageAttachment(organizationId, mailboxId, "INBOX", 7, 0);
    assert.equal(attachment.filename, "report.pdf");
    assert.deepEqual(attachment.content, Buffer.from("%PDF-test-data"));
    assert.deepEqual(calls.scopedIds, [
        [organizationId, mailboxId],
        [organizationId, mailboxId],
    ]);
});

test("inline attachment metadata exposes a normalized CID and inline disposition", async () => {
    const inlineSource = Buffer.from(
        "From: Sender <sender@example.invalid>\r\n" +
        "To: Recipient <recipient@example.invalid>\r\n" +
        "Subject: Inline image\r\n" +
        "MIME-Version: 1.0\r\n" +
        "Content-Type: multipart/related; boundary=\"inline-boundary\"\r\n\r\n" +
        "--inline-boundary\r\nContent-Type: text/html\r\n\r\n" +
        "<img src=\"cid:logo@example.invalid\">\r\n" +
        "--inline-boundary\r\n" +
        "Content-Type: image/png; name=\"logo.png\"\r\n" +
        "Content-Disposition: inline; filename=\"logo.png\"\r\n" +
        "Content-ID: <logo@example.invalid>\r\n" +
        "Content-Transfer-Encoding: base64\r\n\r\n" +
        "iVBORw0KGgo=\r\n--inline-boundary--",
    );
    const { service } = createFixture({ uids: [7], source: inlineSource });

    const message = await service.getMessage(organizationId, mailboxId, "INBOX", 7);
    assert.equal(message.attachments[0].contentId, "logo@example.invalid");
    assert.equal(message.attachments[0].contentDisposition, "inline");
    const attachment = await service.getMessageAttachment(organizationId, mailboxId, "INBOX", 7, 0);
    assert.equal(attachment.contentId, "logo@example.invalid");
    assert.equal(attachment.contentDisposition, "inline");
});

test("incoming attachment at the 5 MiB limit is parseable and downloadable beyond the old 2 MiB cap", async () => {
    const content = Buffer.alloc(5 * 1024 * 1024);
    content.write("%PDF-1.7\n");
    const largeAttachmentSource = Buffer.from(
        "From: Sender <sender@example.invalid>\r\n" +
        "To: Recipient <recipient@example.invalid>\r\n" +
        "Subject: Large attachment\r\n" +
        "MIME-Version: 1.0\r\n" +
        "Content-Type: multipart/mixed; boundary=\"large-boundary\"\r\n\r\n" +
        "--large-boundary\r\nContent-Type: text/plain\r\n\r\nLarge document.\r\n" +
        "--large-boundary\r\n" +
        "Content-Type: application/pdf; name=\"large.pdf\"\r\n" +
        "Content-Disposition: attachment; filename=\"large.pdf\"\r\n" +
        "Content-Transfer-Encoding: base64\r\n\r\n" +
        `${content.toString("base64")}\r\n--large-boundary--`,
    );
    const { service } = createFixture({ uids: [7], source: largeAttachmentSource });

    const message = await service.getMessage(organizationId, mailboxId, "INBOX", 7);
    assert.equal(message.attachments[0].size, content.length);
    const attachment = await service.getMessageAttachment(organizationId, mailboxId, "INBOX", 7, 0);
    assert.equal(attachment.content.length, content.length);
    assert.deepEqual(attachment.content.subarray(0, 9), content.subarray(0, 9));
});

test("incoming attachments above the supported per-file limit are rejected on download", async () => {
    const content = Buffer.alloc(5 * 1024 * 1024 + 1);
    content.write("%PDF-1.7\n");
    const largeAttachmentSource = Buffer.from(
        "From: Sender <sender@example.invalid>\r\n" +
        "To: Recipient <recipient@example.invalid>\r\n" +
        "Subject: Oversized attachment\r\n" +
        "MIME-Version: 1.0\r\n" +
        "Content-Type: multipart/mixed; boundary=\"large-boundary\"\r\n\r\n" +
        "--large-boundary\r\nContent-Type: application/pdf; name=\"large.pdf\"\r\n" +
        "Content-Disposition: attachment; filename=\"large.pdf\"\r\n" +
        "Content-Transfer-Encoding: base64\r\n\r\n" +
        `${content.toString("base64")}\r\n--large-boundary--`,
    );
    const { service } = createFixture({ uids: [7], source: largeAttachmentSource });

    await assert.rejects(
        () => service.getMessageAttachment(organizationId, mailboxId, "INBOX", 7, 0),
        (error: unknown) => error instanceof AppError && error.statusCode === 413,
    );
});
