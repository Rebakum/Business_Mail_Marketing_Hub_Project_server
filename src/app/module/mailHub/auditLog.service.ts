import status from "http-status";
import { z } from "zod";
import { envVars } from "@/app/config/env";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";
import { signCursor, verifySignedCursor } from "@/app/lib/signedCursor";

export const auditLogQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(2048).optional(),
    action: z.string().trim().min(1).max(100).optional(),
    entityType: z.string().trim().min(1).max(100).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
}).strict().refine(
    ({ from, to }) => !from || !to || from <= to,
    { path: ["to"], message: "The end date must not precede the start date." },
);

interface AuditCursor {
    version: 1;
    organizationId: string;
    action: string | null;
    entityType: string | null;
    from: string | null;
    to: string | null;
    createdAt: string;
    id: string;
}

function cursorKey(): string {
    const key = envVars.MAILHUB_CURSOR_SIGNING_KEY;
    if (!key || Buffer.byteLength(key) < 32) {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Activity log pagination is not configured.");
    }
    return key;
}

export async function listAuditLogs(
    organizationId: string,
    input: z.infer<typeof auditLogQuerySchema>,
) {
    const key = cursorKey();
    const context = {
        version: 1 as const,
        organizationId,
        action: input.action ?? null,
        entityType: input.entityType ?? null,
        from: input.from?.toISOString() ?? null,
        to: input.to?.toISOString() ?? null,
    };
    let cursor: AuditCursor | undefined;
    if (input.cursor) {
        const payload = verifySignedCursor(input.cursor, key, "Activity log cursor is invalid or expired.");
        if (
            payload === null ||
            typeof payload !== "object" ||
            !("version" in payload) ||
            payload.version !== 1 ||
            !("organizationId" in payload) ||
            payload.organizationId !== organizationId ||
            !("action" in payload) ||
            payload.action !== context.action ||
            !("entityType" in payload) ||
            payload.entityType !== context.entityType ||
            !("from" in payload) ||
            payload.from !== context.from ||
            !("to" in payload) ||
            payload.to !== context.to ||
            !("createdAt" in payload) ||
            typeof payload.createdAt !== "string" ||
            !Number.isFinite(Date.parse(payload.createdAt)) ||
            !("id" in payload) ||
            typeof payload.id !== "string" ||
            !/^[0-9a-f-]{36}$/i.test(payload.id)
        ) {
            throw new AppError(status.BAD_REQUEST, "Activity log cursor is invalid or expired.");
        }
        cursor = payload as AuditCursor;
    }
    const rows = await prisma.auditLog.findMany({
        where: {
            organizationId,
            ...(input.action ? { action: input.action } : {}),
            ...(input.entityType ? { entityType: input.entityType } : {}),
            ...(input.from || input.to ? {
                createdAt: {
                    ...(input.from ? { gte: input.from } : {}),
                    ...(input.to ? { lte: input.to } : {}),
                },
            } : {}),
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
            actorUserId: true,
            action: true,
            entityType: true,
            entityId: true,
            metadata: true,
            ipAddress: true,
            note: true,
            createdAt: true,
        },
    });
    const hasMore = rows.length > input.limit;
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    return {
        items,
        nextCursor: hasMore && last
            ? signCursor({ ...context, createdAt: last.createdAt.toISOString(), id: last.id }, key)
            : null,
    };
}
