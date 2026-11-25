import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";
import type { MailHubSettingsInput, VerificationMode } from "./mailHubSettings.validation";

export interface MailHubSettingsRecord extends Omit<MailHubSettingsInput, "verificationMode"> {
    verificationMode: VerificationMode;
    organizationId: string;
    createdAt: Date | null;
    updatedAt: Date | null;
}

interface MailHubSettingsRepository {
    organizationExists(organizationId: string): Promise<boolean>;
    mailboxBelongsToOrganization(organizationId: string, mailboxId: string): Promise<boolean>;
    find(organizationId: string): Promise<MailHubSettingsRecord | null>;
    save(organizationId: string, input: MailHubSettingsInput): Promise<MailHubSettingsRecord>;
}

interface CustomerSettingDefaults {
    dailySendLimit: number;
    ratePerMinute: number;
}

function databaseError(): AppError {
    return new AppError(status.INTERNAL_SERVER_ERROR, "Mail Hub settings operation failed.");
}

export function createMailHubSettingsService(repository: MailHubSettingsRepository) {
    async function requireOrganization(organizationId: string): Promise<void> {
        let exists: boolean;
        try {
            exists = await repository.organizationExists(organizationId);
        } catch {
            throw databaseError();
        }
        if (!exists) throw new AppError(status.NOT_FOUND, "Organization not found.");
    }

    return {
        async get(organizationId: string, customerDefaults?: CustomerSettingDefaults) {
            await requireOrganization(organizationId);
            let settings: MailHubSettingsRecord | null;
            try {
                settings = await repository.find(organizationId);
            } catch {
                throw databaseError();
            }
            const result = settings ?? {
                organizationId,
                dailySendLimit: null,
                ratePerMinute: null,
                defaultMailboxId: null,
                verificationMode: "WARN" as const,
                createdAt: null,
                updatedAt: null,
            };
            if (!customerDefaults) return result;
            return {
                ...result,
                dailySendLimit: Math.min(
                    result.dailySendLimit ?? customerDefaults.dailySendLimit,
                    customerDefaults.dailySendLimit,
                ),
                ratePerMinute: Math.min(
                    result.ratePerMinute ?? customerDefaults.ratePerMinute,
                    customerDefaults.ratePerMinute,
                ),
            };
        },

        async put(organizationId: string, input: MailHubSettingsInput) {
            await requireOrganization(organizationId);
            if (input.defaultMailboxId !== null) {
                let mailboxBelongsToOrganization: boolean;
                try {
                    mailboxBelongsToOrganization = await repository.mailboxBelongsToOrganization(
                        organizationId,
                        input.defaultMailboxId,
                    );
                } catch {
                    throw databaseError();
                }
                if (!mailboxBelongsToOrganization) {
                    throw new AppError(status.BAD_REQUEST, "Default mailbox must belong to this organization.");
                }
            }
            try {
                return await repository.save(organizationId, input);
            } catch {
                throw databaseError();
            }
        },
    };
}

export const MailHubSettingsService = createMailHubSettingsService({
    async organizationExists(organizationId) {
        const organization = await prisma.organization.findFirst({
            where: { id: organizationId, isDeleted: false },
            select: { id: true },
        });
        return organization !== null;
    },
    async mailboxBelongsToOrganization(organizationId, mailboxId) {
        const mailbox = await prisma.mailbox.findFirst({
            where: { id: mailboxId, organizationId },
            select: { id: true },
        });
        return mailbox !== null;
    },
    find(organizationId) {
        return prisma.mailHubSettings.findUnique({ where: { organizationId } });
    },
    save(organizationId, input) {
        return prisma.mailHubSettings.upsert({
            where: { organizationId },
            create: { organizationId, ...input },
            update: input,
        });
    },
});
