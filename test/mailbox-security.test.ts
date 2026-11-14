import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createMailboxCredentialCipher,
    type MailboxEncryptionEnvironment,
} from "../src/app/lib/mailboxCredentials";
import {
    MailboxConfigurationError,
    validateMailboxConnectionConfig,
} from "../src/app/lib/mailboxConfig";

const validKey = "a".repeat(64);

function environment(
    overrides: Partial<MailboxEncryptionEnvironment> = {},
): MailboxEncryptionEnvironment {
    return {
        MAILHUB_ENCRYPTION_KEY: validKey,
        MAILHUB_ENCRYPTION_KEY_VERSION: "v1",
        ...overrides,
    };
}

test("mailbox credentials encrypt and decrypt with AES-256-GCM", () => {
    const cipher = createMailboxCredentialCipher(() => environment());
    const envelope = cipher.encrypt("synthetic-mailbox-password");

    assert.equal(envelope.credentialCiphertext instanceof Uint8Array, true);
    assert.equal(envelope.credentialNonce.length, 12);
    assert.equal(envelope.credentialAuthTag.length, 16);
    assert.equal(envelope.credentialKeyVersion, "v1");
    assert.equal(cipher.decrypt(envelope), "synthetic-mailbox-password");
});

test("repeated encryption uses different nonces", () => {
    const cipher = createMailboxCredentialCipher(() => environment());
    const first = cipher.encrypt("same-secret");
    const second = cipher.encrypt("same-secret");

    assert.notDeepEqual(first.credentialNonce, second.credentialNonce);
});

test("missing and invalid encryption configuration fails closed", () => {
    const missingCipher = createMailboxCredentialCipher(() => ({}));
    assert.throws(() => missingCipher.encrypt("secret"), /configuration is missing or invalid|version is missing or invalid/);

    const invalidCipher = createMailboxCredentialCipher(() =>
        environment({ MAILHUB_ENCRYPTION_KEY: "not-a-hex-key" }),
    );
    assert.throws(() => invalidCipher.encrypt("secret"), /configuration is missing or invalid/);

    const invalidVersionCipher = createMailboxCredentialCipher(() =>
        environment({ MAILHUB_ENCRYPTION_KEY_VERSION: "" }),
    );
    assert.throws(() => invalidVersionCipher.encrypt("secret"), /version is missing or invalid/);
});

test("tampered ciphertext and invalid authentication tags are rejected", () => {
    const cipher = createMailboxCredentialCipher(() => environment());
    const envelope = cipher.encrypt("synthetic-secret");
    const changedCiphertext = Buffer.from(envelope.credentialCiphertext);
    changedCiphertext[0] ^= 0xff;

    assert.throws(
        () => cipher.decrypt({ ...envelope, credentialCiphertext: changedCiphertext }),
        /could not be decrypted/,
    );

    const changedTag = Buffer.from(envelope.credentialAuthTag);
    changedTag[0] ^= 0xff;
    assert.throws(
        () => cipher.decrypt({ ...envelope, credentialAuthTag: changedTag }),
        /could not be decrypted/,
    );
});

test("incomplete credential envelopes are rejected", () => {
    const cipher = createMailboxCredentialCipher(() => environment());
    assert.throws(
        () =>
            cipher.decrypt({
                credentialCiphertext: null,
                credentialNonce: null,
                credentialAuthTag: null,
                credentialKeyVersion: null,
            }),
        /encryption data is incomplete/,
    );
});

test("previous key versions remain decryptable during key rotation", () => {
    const oldEnvironment = environment();
    const oldCipher = createMailboxCredentialCipher(() => oldEnvironment);
    const envelope = oldCipher.encrypt("rotating-secret");

    const newEnvironment = environment({
        MAILHUB_ENCRYPTION_KEY: "b".repeat(64),
        MAILHUB_ENCRYPTION_KEY_VERSION: "v2",
        MAILHUB_PREVIOUS_ENCRYPTION_KEYS: JSON.stringify({ v1: validKey }),
    });
    const newCipher = createMailboxCredentialCipher(() => newEnvironment);

    assert.equal(newCipher.decrypt(envelope), "rotating-secret");
    assert.equal(newCipher.encrypt("new-secret").credentialKeyVersion, "v2");
});

test("mailbox-bound AAD prevents moving ciphertext between organizations or mailboxes", () => {
    const cipher = createMailboxCredentialCipher(() => environment());
    const context = {
        organizationId: "organization-a",
        mailboxId: "mailbox-a",
    };
    const envelope = cipher.encrypt("bound-secret", context);

    assert.equal(envelope.credentialKeyVersion, "aad1:v1");
    assert.equal(cipher.decrypt(envelope, context), "bound-secret");
    assert.throws(
        () => cipher.decrypt(envelope, { ...context, organizationId: "organization-b" }),
        /could not be decrypted/,
    );
    assert.throws(
        () => cipher.decrypt(envelope, { ...context, mailboxId: "mailbox-b" }),
        /could not be decrypted/,
    );
    assert.throws(() => cipher.decrypt(envelope), /identity is required/);
});

test("mailbox-bound credentials remain decryptable across key rotation", () => {
    const oldCipher = createMailboxCredentialCipher(() => environment());
    const context = { organizationId: "organization-a", mailboxId: "mailbox-a" };
    const envelope = oldCipher.encrypt("bound-rotating-secret", context);
    const rotatedCipher = createMailboxCredentialCipher(() => environment({
        MAILHUB_ENCRYPTION_KEY: "b".repeat(64),
        MAILHUB_ENCRYPTION_KEY_VERSION: "v2",
        MAILHUB_PREVIOUS_ENCRYPTION_KEYS: JSON.stringify({ v1: validKey }),
    }));

    assert.equal(rotatedCipher.decrypt(envelope, context), "bound-rotating-secret");
    assert.equal(rotatedCipher.encrypt("new-bound-secret", context).credentialKeyVersion, "aad1:v2");
});

test("legacy unbound credential envelopes remain decryptable during rollout", () => {
    const cipher = createMailboxCredentialCipher(() => environment());
    const legacyEnvelope = cipher.encrypt("legacy-secret");

    assert.equal(cipher.decrypt(legacyEnvelope, {
        organizationId: "organization-a",
        mailboxId: "mailbox-a",
    }), "legacy-secret");
});

test("mailbox connection configuration validates host, port, secure setting and username", () => {
    assert.deepEqual(
        validateMailboxConnectionConfig({
            host: "IMAP.Example.com",
            port: 993,
            secure: true,
            username: "mailbox@example.com",
        }),
        {
            host: "imap.example.com",
            port: 993,
            secure: true,
            username: "mailbox@example.com",
            saveToSent: true,
        },
    );

    for (const host of ["https://imap.example.com", "imap.example.com/path", "not a host"]) {
        assert.throws(
            () => validateMailboxConnectionConfig({
                host,
                port: 993,
                secure: true,
                username: "mailbox@example.com",
            }),
            MailboxConfigurationError,
        );
    }

    for (const port of [0, 65536, 993.5]) {
        assert.throws(
            () => validateMailboxConnectionConfig({
                host: "imap.example.com",
                port,
                secure: true,
                username: "mailbox@example.com",
            }),
            MailboxConfigurationError,
        );
    }

    assert.deepEqual(
        validateMailboxConnectionConfig({
            host: "imap.example.com",
            port: 993,
            secure: true,
            username: "support@example.com",
            smtp: {
                host: "SMTP.Example.com",
                port: 465,
                secure: true,
            },
        }),
        {
            host: "imap.example.com",
            port: 993,
            secure: true,
            username: "support@example.com",
            saveToSent: true,
            smtp: {
                host: "smtp.example.com",
                port: 465,
                secure: true,
            },
        },
    );
    assert.equal(validateMailboxConnectionConfig({
        host: "imap.gmail.com",
        port: 993,
        secure: true,
        username: "support@gmail.com",
        smtp: { host: "smtp.gmail.com", port: 465, secure: true },
    }, "gmail").saveToSent, false);
    assert.equal(validateMailboxConnectionConfig({
        host: "imap.example.com",
        port: 993,
        secure: true,
        username: "support@example.com",
        saveToSent: true,
    }, "office365").saveToSent, true);
    assert.throws(
        () => validateMailboxConnectionConfig({
            host: "imap.example.com",
            port: 993,
            secure: true,
            username: "support@example.com",
            smtp: {
                host: "smtp.example.com",
                port: 465,
                secure: true,
                password: "plaintext-smtp-password",
            },
        }),
        MailboxConfigurationError,
    );
});

test("plaintext secrets and unknown properties are rejected without echoing values", () => {
    const password = "do-not-echo-this-password";
    assert.throws(
        () => validateMailboxConnectionConfig({
            host: "imap.example.com",
            port: 993,
            secure: true,
            username: "mailbox@example.com",
            password,
        }),
        (error: unknown) => {
            assert.ok(error instanceof MailboxConfigurationError);
            assert.doesNotMatch(error.message, new RegExp(password));
            return true;
        },
    );

    assert.throws(
        () => validateMailboxConnectionConfig({
            host: "imap.example.com",
            port: 993,
            secure: true,
            username: "mailbox@example.com",
            accessToken: "secret-token",
        }),
        MailboxConfigurationError,
    );
});
