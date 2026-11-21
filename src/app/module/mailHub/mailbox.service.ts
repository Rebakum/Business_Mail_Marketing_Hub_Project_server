import status from "http-status";
import { randomUUID } from "node:crypto";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { envVars } from "@/app/config/env";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";
import {
    MailboxCredentialEncryptionError,
    createMailboxCredentialCipher,
    type MailboxCredentialContext,
    type MailboxCredentialEnvelope,
} from "@/app/lib/mailboxCredentials";
import {
    MailboxConfigurationError,
    validateMailboxConnectionConfig,
    type MailboxConnectionConfig,
} from "@/app/lib/mailboxConfig";
import type { CreateMailboxInput, UpdateMailboxInput } from "./mailbox.validation";

const mailboxPublicSelect = {
    id: true,
    organizationId: true,
    email: true,
    provider: true,
    connectionConfig: true,
    connectionStatus: true,
    syncStatus: true,
    lastVerifiedAt: true,
    lastSyncAt: true,
    lastErrorCode: true,
    createdAt: true,
    updatedAt: true,
} satisfies Prisma.MailboxSelect;

export type MailboxRecord = Prisma.MailboxGetPayload<{ select: typeof mailboxPublicSelect }>;

export type MailboxConfiguration = Omit<MailboxRecord, "connectionConfig"> & {
    connectionConfig: MailboxConnectionConfig;
};

interface MailboxCreateData {
    id: string;
    organizationId: string;
    createdById: string;
    email: string;
    provider: string;
    connectionConfig: MailboxConnectionConfig;
    credentialEnvelope: MailboxCredentialEnvelope;
}

interface MailboxUpdateData {
    email?: string;
    provider?: string;
    connectionConfig?: MailboxConnectionConfig;
    credentialEnvelope?: MailboxCredentialEnvelope;
    connectionStatus?: "UNCONFIGURED";
    lastVerifiedAt?: null;
    lastErrorCode?: null;
}

export interface MailboxRepository {
    organizationExists(organizationId: string): Promise<boolean>;
    listOrganizations(userId?: string): Promise<Array<{ id: string; name: string }>>;
    create(data: MailboxCreateData): Promise<MailboxRecord>;
    list(organizationId: string): Promise<MailboxRecord[]>;
    find(organizationId: string, mailboxId: string): Promise<MailboxRecord | null>;
    update(organizationId: string, mailboxId: string, data: MailboxUpdateData): Promise<number>;
    delete(organizationId: string, mailboxId: string): Promise<number>;
}

function toPublicConfiguration(record: MailboxRecord): MailboxConfiguration {
    try {
        return {
            ...record,
            connectionConfig: validateMailboxConnectionConfig(record.connectionConfig),
        };
    } catch {
        throw new AppError(status.INTERNAL_SERVER_ERROR, "Mailbox configuration could not be read safely.");
    }
}

function toSafeDatabaseError(error: unknown): never {
    if (error instanceof AppError) {
        throw error;
    }

    if (
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2002"
    ) {
        throw new AppError(status.CONFLICT, "A mailbox with this email already exists in the organization.");
    }

    throw new AppError(status.INTERNAL_SERVER_ERROR, "Mailbox configuration operation failed.");
}

export function createMailboxService(
    repository: MailboxRepository,
    encryptCredential: (
        credential: string,
        context?: MailboxCredentialContext,
    ) => MailboxCredentialEnvelope =
        createMailboxCredentialCipher(() => envVars).encrypt,
) {
    async function requireOrganization(organizationId: string): Promise<void> {
        if (!(await repository.organizationExists(organizationId))) {
            throw new AppError(status.NOT_FOUND, "Organization not found.");
        }
    }

    function validateConfig(input: unknown): MailboxConnectionConfig {
        try {
            return validateMailboxConnectionConfig(input);
        } catch (error) {
            if (error instanceof MailboxConfigurationError) {
                throw new AppError(status.BAD_REQUEST, error.message);
            }
            throw error;
        }
    }

    function encrypt(
        credential: string,
        context: MailboxCredentialContext,
    ): MailboxCredentialEnvelope {
        try {
            return encryptCredential(credential, context);
        } catch (error) {
            if (error instanceof MailboxCredentialEncryptionError) {
                throw new AppError(status.SERVICE_UNAVAILABLE, "Mailbox credential encryption is unavailable.");
            }
            throw error;
        }
    }

    return {
        async listOrganizations(userId?: string): Promise<Array<{ id: string; name: string }>> {
            try {
                return await repository.listOrganizations(userId);
            } catch {
                throw new AppError(status.INTERNAL_SERVER_ERROR, "Organizations could not be retrieved.");
            }
        },

        async create(
            organizationId: string,
            createdById: string,
            input: CreateMailboxInput,
        ): Promise<MailboxConfiguration> {
            try {
                await requireOrganization(organizationId);
                const connectionConfig = validateConfig(input.connectionConfig);
                const id = randomUUID();
                const context = { organizationId, mailboxId: id };
                const credentialEnvelope = encrypt(input.credential, context);
                const record = await repository.create({
                    id,
                    organizationId,
                    createdById,
                    email: input.email,
                    provider: input.provider,
                    connectionConfig,
                    credentialEnvelope,
                });
                return toPublicConfiguration(record);
            } catch (error) {
                return toSafeDatabaseError(error);
            }
        },

        async list(organizationId: string): Promise<MailboxConfiguration[]> {
            try {
                await requireOrganization(organizationId);
                return (await repository.list(organizationId)).map(toPublicConfiguration);
            } catch (error) {
                return toSafeDatabaseError(error);
            }
        },

        async get(organizationId: string, mailboxId: string): Promise<MailboxConfiguration> {
            try {
                await requireOrganization(organizationId);
                const record = await repository.find(organizationId, mailboxId);
                if (!record) {
                    throw new AppError(status.NOT_FOUND, "Mailbox not found.");
                }
                return toPublicConfiguration(record);
            } catch (error) {
                return toSafeDatabaseError(error);
            }
        },

        async update(
            organizationId: string,
            mailboxId: string,
            input: UpdateMailboxInput,
        ): Promise<MailboxConfiguration> {
            try {
                await requireOrganization(organizationId);
                const existing = await repository.find(organizationId, mailboxId);
                if (!existing) {
                    throw new AppError(status.NOT_FOUND, "Mailbox not found.");
                }

                const data: MailboxUpdateData = {};
                if (input.email !== undefined) data.email = input.email;
                if (input.provider !== undefined) data.provider = input.provider;
                if (input.connectionConfig !== undefined) {
                    data.connectionConfig = validateConfig(input.connectionConfig);
                }
                if (input.credential !== undefined) {
                    data.credentialEnvelope = encrypt(input.credential, { organizationId, mailboxId });
                }
                if (input.connectionConfig !== undefined || input.credential !== undefined) {
                    data.connectionStatus = "UNCONFIGURED";
                    data.lastVerifiedAt = null;
                    data.lastErrorCode = null;
                }

                const updatedCount = await repository.update(organizationId, mailboxId, data);
                if (updatedCount !== 1) {
                    throw new AppError(status.NOT_FOUND, "Mailbox not found.");
                }

                const updated = await repository.find(organizationId, mailboxId);
                if (!updated) {
                    throw new AppError(status.NOT_FOUND, "Mailbox not found.");
                }
                return toPublicConfiguration(updated);
            } catch (error) {
                return toSafeDatabaseError(error);
            }
        },

        async delete(organizationId: string, mailboxId: string): Promise<void> {
            try {
                await requireOrganization(organizationId);
                const deletedCount = await repository.delete(organizationId, mailboxId);
                if (deletedCount !== 1) {
                    throw new AppError(status.NOT_FOUND, "Mailbox not found.");
                }
            } catch (error) {
                return toSafeDatabaseError(error);
            }
        },
    };
}

const prismaMailboxRepository: MailboxRepository = {
    async organizationExists(organizationId) {
        const organization = await prisma.organization.findUnique({
            where: { id: organizationId },
            select: { id: true },
        });
        return organization !== null;
    },
    listOrganizations(userId?: string) {
        return prisma.organization.findMany({
            where: {
                isDeleted: false,
                ...(userId ? {
                    members: {
                        some: { userId, removedAt: null, role: "OWNER" },
                    },
                } : {}),
            },
            orderBy: { name: "asc" },
            select: { id: true, name: true },
        });
    },
    create(data) {
        return prisma.mailbox.create({
            data: {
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
            },
            select: mailboxPublicSelect,
        });
    },
    list(organizationId) {
        return prisma.mailbox.findMany({
            where: { organizationId },
            orderBy: { createdAt: "desc" },
            select: mailboxPublicSelect,
        });
    },
    find(organizationId, mailboxId) {
        return prisma.mailbox.findFirst({
            where: { id: mailboxId, organizationId },
            select: mailboxPublicSelect,
        });
    },
    async update(organizationId, mailboxId, input) {
        const { credentialEnvelope, ...data } = input;
        const result = await prisma.mailbox.updateMany({
            where: { id: mailboxId, organizationId },
            data: {
                ...data,
                ...(credentialEnvelope
                    ? {
                        credentialCiphertext: Buffer.from(credentialEnvelope.credentialCiphertext),
                        credentialNonce: Buffer.from(credentialEnvelope.credentialNonce),
                        credentialAuthTag: Buffer.from(credentialEnvelope.credentialAuthTag),
                        credentialKeyVersion: credentialEnvelope.credentialKeyVersion,
                    }
                    : {}),
            },
        });
        return result.count;
    },
    async delete(organizationId, mailboxId) {
        const result = await prisma.mailbox.deleteMany({
            where: { id: mailboxId, organizationId },
        });
        return result.count;
    },
};

export const MailboxService = createMailboxService(prismaMailboxRepository);

export async function recordMailboxVerification(
    organizationId: string,
    mailboxId: string,
    outcome: { connected: boolean; authenticationFailed?: boolean },
): Promise<void> {
    try {
        const result = await prisma.mailbox.updateMany({
            where: { id: mailboxId, organizationId },
            data: outcome.connected
                ? { connectionStatus: "CONNECTED", lastVerifiedAt: new Date(), lastErrorCode: null }
                : {
                    connectionStatus: outcome.authenticationFailed ? "AUTH_FAILED" : "ERROR",
                    lastErrorCode: outcome.authenticationFailed ? "AUTH_FAILED" : "CONNECTION_FAILED",
                },
        });
        if (result.count !== 1) throw new AppError(status.NOT_FOUND, "Mailbox not found.");
    } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(status.INTERNAL_SERVER_ERROR, "Mailbox verification status could not be saved.");
    }
}
