import status from "http-status";
import { z } from "zod";
import { envVars } from "@/app/config/env";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";
import { signCursor, verifySignedCursor } from "@/app/lib/signedCursor";
import type {
    suppressionInputSchema,
    suppressionListQuerySchema,
    suppressionRemovalSchema,
} from "./mailMarketing.validation";

type SuppressionQuery = z.infer<typeof suppressionListQuerySchema>;

interface SuppressionCursor {
    version: 1;
    organizationId: string;
    search: string | null;
    reason: string | null;
    createdAt: string;
    id: string;
}

function cursorKey(): string {
    const key = envVars.MAILHUB_CURSOR_SIGNING_KEY;
    if (!key || Buffer.byteLength(key) < 32) {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Suppression pagination is not configured.");
    }
    return key;
}

export async function listSuppressions(organizationId: string, input: SuppressionQuery) {
    const key = cursorKey();
    const context = {
        version: 1 as const,
        organizationId,
        search: input.search?.toLowerCase() || null,
        reason: input.reason ?? null,
    };
    let cursor: SuppressionCursor | undefined;
    if (input.cursor) {
        const payload = verifySignedCursor(input.cursor, key, "Suppression cursor is invalid or expired.");
        if (
            payload === null ||
            typeof payload !== "object" ||
            !("version" in payload) ||
            payload.version !== 1 ||
            !("organizationId" in payload) ||
            payload.organizationId !== organizationId ||
            !("search" in payload) ||
            payload.search !== context.search ||
            !("reason" in payload) ||
            payload.reason !== context.reason ||
            !("createdAt" in payload) ||
            typeof payload.createdAt !== "string" ||
            !Number.isFinite(Date.parse(payload.createdAt)) ||
            !("id" in payload) ||
            typeof payload.id !== "string" ||
            !/^[0-9a-f-]{36}$/i.test(payload.id)
        ) {
            throw new AppError(status.BAD_REQUEST, "Suppression cursor is invalid or expired.");
        }
        cursor = payload as SuppressionCursor;
    }
    const rows = await prisma.suppression.findMany({
        where: {
            organizationId,
            ...(input.reason ? { reason: input.reason } : {}),
            ...(context.search ? { email: { contains: context.search, mode: "insensitive" } } : {}),
            ...(cursor ? {
                OR: [
                    { createdAt: { lt: new Date(cursor.createdAt) } },
                    { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } },
                ],
            } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: input.limit + 1,
        select: {
            id: true,
            email: true,
            reason: true,
            createdAt: true,
            source: true,
            contact: {
                select: {
                    unsubscribeTokens: {
                        where: { usedAt: { not: null } },
                        orderBy: { usedAt: "desc" },
                        take: 1,
                        select: {
                            campaignRecipient: {
                                select: { campaign: { select: { name: true } } },
                            },
                        },
                    },
                },
            },
        },
    });
    const hasMore = rows.length > input.limit;
    const items = rows.slice(0, input.limit).map(({ contact, ...row }) => ({
        ...row,
        campaignName: row.reason === "UNSUBSCRIBE"
            ? contact?.unsubscribeTokens[0]?.campaignRecipient.campaign.name ?? null
            : null,
    }));
    const last = items.at(-1);
    return {
        items,
        nextCursor: hasMore && last
            ? signCursor({ ...context, createdAt: last.createdAt.toISOString(), id: last.id } satisfies SuppressionCursor, key)
            : null,
    };
}

export async function addSuppression(
    organizationId: string,
    input: z.infer<typeof suppressionInputSchema>,
) {
    return prisma.$transaction(async (transaction) => {
        const existing = await transaction.suppression.findUnique({
            where: { organizationId_email: { organizationId, email: input.email } },
            select: { id: true },
        });
        if (existing) throw new AppError(status.CONFLICT, "This address is already suppressed.");
        const contact = await transaction.contact.findFirst({
            where: { organizationId, email: input.email },
            select: { id: true, status: true },
        });
        const suppression = await transaction.suppression.create({
            data: {
                organizationId,
                email: input.email,
                reason: input.reason,
                source: input.source ?? "manual",
                contactId: contact?.id ?? null,
            },
            select: { id: true, contactId: true, email: true, reason: true, createdAt: true, source: true },
        });
        let contactStatusChanged = false;
        if (contact) {
            const changed = await transaction.contact.updateMany({
                where: { id: contact.id, organizationId, status: { not: "ARCHIVED" } },
                data: {
                    status: "SUPPRESSED",
                    ...(input.reason === "UNSUBSCRIBE" ? { marketingConsentAt: null, consentSource: null } : {}),
                },
            });
            contactStatusChanged = changed.count > 0 && contact.status !== "SUPPRESSED";
        }
        return { ...suppression, contactStatusChanged };
    });
}

export async function removeSuppression(
    organizationId: string,
    suppressionId: string,
    input: z.infer<typeof suppressionRemovalSchema>,
) {
    return prisma.$transaction(async (transaction) => {
        const suppression = await transaction.suppression.findFirst({
            where: { id: suppressionId, organizationId },
            select: { id: true, reason: true, contactId: true },
        });
        if (!suppression) throw new AppError(status.NOT_FOUND, "Suppression not found.");
        if (suppression.reason === "COMPLAINT") {
            throw new AppError(status.CONFLICT, "Complaint suppressions cannot be removed here.");
        }
        if (suppression.reason === "UNSUBSCRIBE" && (!input.reOptedIn || !input.note?.trim())) {
            throw new AppError(status.CONFLICT, "Confirm re-opt-in and provide a note before removing this suppression.");
        }
        await transaction.suppression.deleteMany({
            where: { id: suppression.id, organizationId },
        });
        let contactStatusChanged = false;
        if (suppression.contactId) {
            const remaining = await transaction.suppression.count({
                where: { organizationId, contactId: suppression.contactId },
            });
            if (remaining === 0 && suppression.reason === "UNSUBSCRIBE" && input.reOptedIn) {
                const changed = await transaction.contact.updateMany({
                    where: {
                        id: suppression.contactId,
                        organizationId,
                        status: { in: ["SUPPRESSED", "UNSUBSCRIBED"] },
                    },
                    data: {
                        status: "ACTIVE",
                        marketingConsentAt: new Date(),
                        consentSource: "Confirmed re-opt-in",
                    },
                });
                contactStatusChanged = changed.count > 0;
            } else if (remaining === 0) {
                const contact = await transaction.contact.findFirst({
                    where: { id: suppression.contactId, organizationId, status: "SUPPRESSED" },
                    select: { id: true, marketingConsentAt: true },
                });
                if (contact?.marketingConsentAt) {
                    await transaction.contact.update({
                        where: { id: contact.id, organizationId },
                        data: { status: "ACTIVE" },
                    });
                    contactStatusChanged = true;
                }
            }
        }
        return {
            id: suppression.id,
            contactId: suppression.contactId,
            reason: suppression.reason,
            contactStatusChanged,
        };
    });
}
