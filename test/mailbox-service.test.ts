import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountType, MailboxConnectionStatus, MailboxSyncStatus, PlatformRole } from "../prisma/generated/prisma/enums";
import type { Request, Response } from "express";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createMailboxCredentialCipher, type MailboxCredentialEnvelope } from "../src/app/lib/mailboxCredentials";
import { requireSuperAdmin } from "../src/app/middleware/requirePlatformRole";
import {
    createMailboxService,
    type MailboxConfiguration,
    type MailboxRecord,
    type MailboxRepository,
} from "../src/app/module/mailHub/mailbox.service";
import { createMailboxSchema, updateMailboxSchema } from "../src/app/module/mailHub/mailbox.validation";

const organizationA = "00000000-0000-4000-8000-000000000001";
const organizationB = "00000000-0000-4000-8000-000000000002";
const keyHex = "c".repeat(64);

type StoredMailbox = MailboxRecord & {
    createdById: string;
    credentialCiphertext: Uint8Array | null;
    credentialNonce: Uint8Array | null;
    credentialAuthTag: Uint8Array | null;
    credentialKeyVersion: string | null;
};

function publicRecord(record: StoredMailbox): MailboxRecord {
    const {
        createdById: _createdById,
        credentialCiphertext: _credentialCiphertext,
        credentialNonce: _credentialNonce,
        credentialAuthTag: _credentialAuthTag,
        credentialKeyVersion: _credentialKeyVersion,
        ...publicFields
    } = record;
    return publicFields;
}

function createFixture(existingOrganizations = [organizationA, organizationB]) {
    const organizations = new Set(existingOrganizations);
    const records: StoredMailbox[] = [];
    const repository: MailboxRepository = {
        async organizationExists(id) {
            return organizations.has(id);
        },
        async listOrganizations() {
            return [...organizations].map((id) => ({ id, name: `Organization ${id}` }));
        },
        async create(data) {
            const record: StoredMailbox = {
                id: data.id,
                organizationId: data.organizationId,
                createdById: data.createdById,
                email: data.email,
                provider: data.provider,
                connectionConfig: data.connectionConfig,
                credentialCiphertext: Buffer.from(data.credentialEnvelope.credentialCiphertext),
                credentialNonce: Buffer.from(data.credentialEnvelope.credentialNonce),
                credentialAuthTag: Buffer.from(data.credentialEnvelope.credentialAuthTag),
                credentialKeyVersion: data.credentialEnvelope.credentialKeyVersion,
                connectionStatus: MailboxConnectionStatus.UNCONFIGURED,
                syncStatus: MailboxSyncStatus.IDLE,
                lastVerifiedAt: null,
                lastSyncAt: null,
                lastErrorCode: null,
                createdAt: new Date("2026-01-01T00:00:00Z"),
                updatedAt: new Date("2026-01-01T00:00:00Z"),
            };
            records.push(record);
            return publicRecord(record);
        },
        async list(id) {
            return records.filter((record) => record.organizationId === id).map(publicRecord);
        },
        async find(orgId, id) {
            const record = records.find((item) => item.organizationId === orgId && item.id === id);
            return record ? publicRecord(record) : null;
        },
        async update(orgId, id, data) {
            const record = records.find((item) => item.organizationId === orgId && item.id === id);
            if (!record) return 0;
            if (data.email !== undefined) record.email = data.email;
            if (data.provider !== undefined) record.provider = data.provider;
            if (data.connectionConfig !== undefined) record.connectionConfig = data.connectionConfig;
            if (data.credentialEnvelope) {
                record.credentialCiphertext = Buffer.from(data.credentialEnvelope.credentialCiphertext);
                record.credentialNonce = Buffer.from(data.credentialEnvelope.credentialNonce);
                record.credentialAuthTag = Buffer.from(data.credentialEnvelope.credentialAuthTag);
                record.credentialKeyVersion = data.credentialEnvelope.credentialKeyVersion;
            }
            return 1;
        },
        async delete(orgId, id) {
            const index = records.findIndex((record) => record.organizationId === orgId && record.id === id);
            if (index < 0) return 0;
            records.splice(index, 1);
            return 1;
        },
    };

    const cipher = createMailboxCredentialCipher(() => ({
        MAILHUB_ENCRYPTION_KEY: keyHex,
        MAILHUB_ENCRYPTION_KEY_VERSION: "test-v1",
    }));
    return {
        records,
        service: createMailboxService(repository, cipher.encrypt),
    };
}

function createInput(overrides: Record<string, unknown> = {}) {
    return createMailboxSchema.parse({
        email: "Support@Example.com",
        provider: "Custom / Other (self-hosted)",
        connectionConfig: {
            host: "imap.example.com",
            port: 993,
            secure: true,
            username: "support@example.com",
        },
        credential: "synthetic-password",
        ...overrides,
    });
}

async function createMailbox(service: ReturnType<typeof createFixture>["service"]) {
    return service.create(organizationA, "synthetic-admin", createInput());
}

test("SUPER_ADMIN middleware allows SUPER_ADMIN and rejects other roles", () => {
    const invoke = (accountType: AccountType, platformRole: PlatformRole | null) => {
        let nextError: unknown;
        requireSuperAdmin(
            {
                user: {
                    userId: "synthetic-user",
                    email: "admin@example.invalid",
                    accountType,
                    platformRole,
                },
            } as Request,
            {} as Response,
            (error?: unknown) => { nextError = error; },
        );
        return nextError;
    };

    assert.equal(invoke(AccountType.STAFF, PlatformRole.SUPER_ADMIN), undefined);
    assert.ok(invoke(AccountType.STAFF, PlatformRole.EMPLOYEE) instanceof AppError);
    assert.ok(invoke(AccountType.CUSTOMER, PlatformRole.SUPER_ADMIN) instanceof AppError);
});

test("mailbox Zod validation accepts a boolean saveToSent setting and rejects other values", () => {
    const config = {
        host: "imap.example.com",
        port: 993,
        secure: true,
        username: "support@example.com",
    };
    assert.equal(createMailboxSchema.safeParse({
        email: "support@example.com",
        provider: "Provider name with spaces",
        connectionConfig: { ...config, saveToSent: false },
        credential: "synthetic-password",
    }).success, true);
    assert.equal(createMailboxSchema.safeParse({
        email: "support@example.com",
        provider: "imap",
        connectionConfig: { ...config, saveToSent: "false" },
        credential: "synthetic-password",
    }).success, false);
    assert.equal(updateMailboxSchema.safeParse({
        connectionConfig: { ...config, saveToSent: 1 },
    }).success, false);
});

test("missing organization prevents mailbox creation without creating organization data", async () => {
    const { records, service } = createFixture([]);
    await assert.rejects(
        () => service.create(organizationA, "synthetic-admin", createInput()),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    assert.equal(records.length, 0);
});

test("mailbox creation encrypts credentials and excludes all secret fields from response", async () => {
    const { records, service } = createFixture();
    const result = await createMailbox(service);

    assert.equal(records.length, 1);
    assert.notEqual(records[0].credentialCiphertext, null);
    assert.notEqual(records[0].credentialNonce, null);
    assert.notEqual(records[0].credentialAuthTag, null);
    assert.notEqual(records[0].credentialKeyVersion, null);
    assert.doesNotMatch(Buffer.from(records[0].credentialCiphertext!).toString("utf8"), /synthetic-password/);

    const response = JSON.stringify(result);
    for (const secretField of [
        "credentialCiphertext",
        "credentialNonce",
        "credentialAuthTag",
        "credentialKeyVersion",
    ]) {
        assert.equal(secretField in result, false);
        assert.doesNotMatch(response, new RegExp(secretField));
    }
    assert.doesNotMatch(response, /synthetic-password/);
});

test("mailbox listing and reads are scoped to the selected organization", async () => {
    const { service, records } = createFixture();
    await createMailbox(service);

    assert.equal((await service.list(organizationA)).length, 1);
    assert.equal((await service.list(organizationB)).length, 0);
    await assert.rejects(
        () => service.get(organizationB, records[0].id),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
});

test("organization selector returns only non-secret organization identifiers and names", async () => {
    const { service } = createFixture();
    assert.deepEqual(await service.listOrganizations(), [
        { id: organizationA, name: `Organization ${organizationA}` },
        { id: organizationB, name: `Organization ${organizationB}` },
    ]);
});

test("updates rotate credentials with a fresh nonce and preserve them for non-credential changes", async () => {
    const { records, service } = createFixture();
    await createMailbox(service);
    const originalEnvelope: MailboxCredentialEnvelope = {
        credentialCiphertext: Buffer.from(records[0].credentialCiphertext!),
        credentialNonce: Buffer.from(records[0].credentialNonce!),
        credentialAuthTag: Buffer.from(records[0].credentialAuthTag!),
        credentialKeyVersion: records[0].credentialKeyVersion!,
    };

    await service.update(
        organizationA,
        records[0].id,
        updateMailboxSchema.parse({ provider: "imap-secure" }),
    );
    assert.deepEqual(records[0].credentialNonce, originalEnvelope.credentialNonce);
    assert.deepEqual(records[0].credentialCiphertext, originalEnvelope.credentialCiphertext);

    await service.update(
        organizationA,
        records[0].id,
        updateMailboxSchema.parse({ credential: "new-synthetic-password" }),
    );
    assert.notDeepEqual(records[0].credentialNonce, originalEnvelope.credentialNonce);
    const cipher = createMailboxCredentialCipher(() => ({
        MAILHUB_ENCRYPTION_KEY: keyHex,
        MAILHUB_ENCRYPTION_KEY_VERSION: "test-v1",
    }));
    assert.equal(
        cipher.decrypt({
            credentialCiphertext: records[0].credentialCiphertext,
            credentialNonce: records[0].credentialNonce,
            credentialAuthTag: records[0].credentialAuthTag,
            credentialKeyVersion: records[0].credentialKeyVersion,
        }, { organizationId: organizationA, mailboxId: records[0].id }),
        "new-synthetic-password",
    );
});

test("cross-organization update and delete do not modify another organization's mailbox", async () => {
    const { records, service } = createFixture();
    await createMailbox(service);

    await assert.rejects(
        () => service.update(organizationB, records[0].id, updateMailboxSchema.parse({ provider: "other" })),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    await assert.rejects(
        () => service.delete(organizationB, records[0].id),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].provider, "Custom / Other (self-hosted)");
});

test("delete removes only the mailbox selected by organization and id", async () => {
    const { records, service } = createFixture();
    await createMailbox(service);
    await service.delete(organizationA, records[0].id);
    assert.equal(records.length, 0);
});

test("invalid configuration and plaintext secrets are rejected without persistence", async () => {
    const { records, service } = createFixture();
    const invalidConfig = createInput({
        connectionConfig: {
            host: "imap.example.com",
            port: 993,
            secure: true,
            username: "support@example.com",
            password: "should-not-be-stored",
        },
    });

    await assert.rejects(
        () => service.create(organizationA, "synthetic-admin", invalidConfig),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );
    assert.equal(records.length, 0);
});
