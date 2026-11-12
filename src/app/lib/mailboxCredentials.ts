import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const AES_256_KEY_BYTES = 32;
const AES_GCM_NONCE_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const KEY_VERSION_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const ENVELOPE_KEY_VERSION_PATTERN = /^(?:aad1:)?[a-zA-Z0-9._-]{1,64}$/;
const AAD_VERSION_PREFIX = "aad1:";

export interface MailboxCredentialEnvelope {
    credentialCiphertext: Uint8Array;
    credentialNonce: Uint8Array;
    credentialAuthTag: Uint8Array;
    credentialKeyVersion: string;
}

export interface NullableMailboxCredentialEnvelope {
    credentialCiphertext: Uint8Array | null;
    credentialNonce: Uint8Array | null;
    credentialAuthTag: Uint8Array | null;
    credentialKeyVersion: string | null;
}

export interface MailboxEncryptionEnvironment {
    MAILHUB_ENCRYPTION_KEY?: string;
    MAILHUB_ENCRYPTION_KEY_VERSION?: string;
    MAILHUB_PREVIOUS_ENCRYPTION_KEYS?: string;
}

export interface MailboxCredentialContext {
    organizationId: string;
    mailboxId: string;
}

export class MailboxCredentialEncryptionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "MailboxCredentialEncryptionError";
    }
}

interface EncryptionConfiguration {
    activeVersion: string;
    keysByVersion: Map<string, Buffer>;
}

function parseKey(keyHex: string | undefined): Buffer {
    if (!keyHex || !HEX_KEY_PATTERN.test(keyHex)) {
        throw new MailboxCredentialEncryptionError(
            "Mailbox credential encryption key configuration is missing or invalid.",
        );
    }

    const key = Buffer.from(keyHex, "hex");
    if (key.length !== AES_256_KEY_BYTES) {
        throw new MailboxCredentialEncryptionError(
            "Mailbox credential encryption key configuration is missing or invalid.",
        );
    }
    return key;
}

function readEncryptionConfiguration(
    environment: MailboxEncryptionEnvironment,
): EncryptionConfiguration {
    const activeVersion = environment.MAILHUB_ENCRYPTION_KEY_VERSION;
    if (!activeVersion || !KEY_VERSION_PATTERN.test(activeVersion)) {
        throw new MailboxCredentialEncryptionError(
            "Mailbox credential encryption key version is missing or invalid.",
        );
    }

    const keysByVersion = new Map<string, Buffer>([
        [activeVersion, parseKey(environment.MAILHUB_ENCRYPTION_KEY)],
    ]);

    const previousKeysJson = environment.MAILHUB_PREVIOUS_ENCRYPTION_KEYS;
    if (previousKeysJson?.trim()) {
        let previousKeys: unknown;
        try {
            previousKeys = JSON.parse(previousKeysJson);
        } catch {
            throw new MailboxCredentialEncryptionError(
                "Previous mailbox encryption key configuration is invalid.",
            );
        }

        if (
            previousKeys === null ||
            typeof previousKeys !== "object" ||
            Array.isArray(previousKeys)
        ) {
            throw new MailboxCredentialEncryptionError(
                "Previous mailbox encryption key configuration is invalid.",
            );
        }

        for (const [version, keyHex] of Object.entries(previousKeys)) {
            if (
                !KEY_VERSION_PATTERN.test(version) ||
                version === activeVersion ||
                typeof keyHex !== "string"
            ) {
                throw new MailboxCredentialEncryptionError(
                    "Previous mailbox encryption key configuration is invalid.",
                );
            }
            keysByVersion.set(version, parseKey(keyHex));
        }
    }

    return { activeVersion, keysByVersion };
}

function validateEnvelope(
    envelope: NullableMailboxCredentialEnvelope,
): asserts envelope is MailboxCredentialEnvelope {
    const values = [
        envelope.credentialCiphertext,
        envelope.credentialNonce,
        envelope.credentialAuthTag,
        envelope.credentialKeyVersion,
    ];
    const presentCount = values.filter((value) => value !== null && value !== undefined).length;

    if (presentCount !== values.length) {
        throw new MailboxCredentialEncryptionError(
            "Mailbox credential encryption data is incomplete.",
        );
    }

    if (
        !(envelope.credentialCiphertext instanceof Uint8Array) ||
        envelope.credentialCiphertext.length === 0 ||
        !(envelope.credentialNonce instanceof Uint8Array) ||
        envelope.credentialNonce.length !== AES_GCM_NONCE_BYTES ||
        !(envelope.credentialAuthTag instanceof Uint8Array) ||
        envelope.credentialAuthTag.length !== AES_GCM_TAG_BYTES ||
        typeof envelope.credentialKeyVersion !== "string" ||
        !ENVELOPE_KEY_VERSION_PATTERN.test(envelope.credentialKeyVersion)
    ) {
        throw new MailboxCredentialEncryptionError(
            "Mailbox credential encryption data is invalid.",
        );
    }
}

export function createMailboxCredentialCipher(
    getEnvironment: () => MailboxEncryptionEnvironment = () => process.env,
) {
    function associatedData(context: MailboxCredentialContext): Buffer {
        return Buffer.from(JSON.stringify([
            "resurpass-mailbox-credential",
            1,
            context.organizationId,
            context.mailboxId,
        ]), "utf8");
    }

    return {
        encrypt(
            plaintext: string,
            context?: MailboxCredentialContext,
        ): MailboxCredentialEnvelope {
            if (typeof plaintext !== "string" || plaintext.length === 0) {
                throw new MailboxCredentialEncryptionError(
                    "Mailbox credential must be a non-empty string.",
                );
            }

            const configuration = readEncryptionConfiguration(getEnvironment());
            const nonce = randomBytes(AES_GCM_NONCE_BYTES);
            const cipher = createCipheriv(
                "aes-256-gcm",
                configuration.keysByVersion.get(configuration.activeVersion)!,
                nonce,
            );
            if (context) cipher.setAAD(associatedData(context));
            const ciphertext = Buffer.concat([
                cipher.update(plaintext, "utf8"),
                cipher.final(),
            ]);

            return {
                credentialCiphertext: ciphertext,
                credentialNonce: nonce,
                credentialAuthTag: cipher.getAuthTag(),
                credentialKeyVersion: context
                    ? `${AAD_VERSION_PREFIX}${configuration.activeVersion}`
                    : configuration.activeVersion,
            };
        },

        decrypt(
            envelope: NullableMailboxCredentialEnvelope,
            context?: MailboxCredentialContext,
        ): string {
            validateEnvelope(envelope);
            const configuration = readEncryptionConfiguration(getEnvironment());
            const bound = envelope.credentialKeyVersion.startsWith(AAD_VERSION_PREFIX);
            const version = bound
                ? envelope.credentialKeyVersion.slice(AAD_VERSION_PREFIX.length)
                : envelope.credentialKeyVersion;
            if (bound && !context) {
                throw new MailboxCredentialEncryptionError(
                    "Mailbox credential identity is required for decryption.",
                );
            }
            const key = configuration.keysByVersion.get(version);
            if (!key) {
                throw new MailboxCredentialEncryptionError(
                    "Mailbox credential encryption key version is unavailable.",
                );
            }

            try {
                const decipher = createDecipheriv(
                    "aes-256-gcm",
                    key,
                    Buffer.from(envelope.credentialNonce),
                );
                if (bound && context) decipher.setAAD(associatedData(context));
                decipher.setAuthTag(Buffer.from(envelope.credentialAuthTag));
                return Buffer.concat([
                    decipher.update(Buffer.from(envelope.credentialCiphertext)),
                    decipher.final(),
                ]).toString("utf8");
            } catch {
                throw new MailboxCredentialEncryptionError(
                    "Mailbox credential could not be decrypted.",
                );
            }
        },
    };
}
