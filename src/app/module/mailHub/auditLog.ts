import { randomUUID } from "node:crypto";
import { prisma } from "@/app/lib/prisma";

type AuditMetadata = Record<string, unknown>;

interface AuditEntry {
    organizationId: string;
    actorUserId?: string | null;
    action: string;
    entityType: string;
    entityId?: string | null;
    metadata?: AuditMetadata;
    ipAddress?: string | null;
    note?: string | null;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function sanitizeAuditMetadata(metadata: AuditMetadata = {}): Record<string, string | number | string[]> {
    const safe: Record<string, string | number | string[]> = {};
    for (const [key, value] of Object.entries(metadata)) {
        if (!/^(?:id|ids|[a-zA-Z]+Ids?|[a-zA-Z]+Counts?)$/i.test(key)) continue;
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
            safe[key] = value;
        } else if (typeof value === "string" && uuidPattern.test(value)) {
            safe[key] = value;
        } else if (
            Array.isArray(value) &&
            value.length <= 500 &&
            value.every((item) => typeof item === "string" && uuidPattern.test(item))
        ) {
            safe[key] = value;
        }
    }
    return safe;
}

export function sanitizeAuditNote(note: string | null | undefined): string | null {
    if (!note) return null;
    const safe = note
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[address redacted]")
        .replace(/\b(?:password|passphrase|token|secret|authorization|credential)\s*[:=]\s*\S+/gi, "[secret redacted]")
        .replace(/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[token redacted]")
        .trim()
        .slice(0, 500);
    return safe || null;
}

export function createAuditRecorder(
    create: (entry: Record<string, unknown>) => Promise<unknown>,
) {
    return (entry: AuditEntry): void => {
        void create({
            id: randomUUID(),
            organizationId: entry.organizationId,
            actorUserId: entry.actorUserId && uuidPattern.test(entry.actorUserId) ? entry.actorUserId : null,
            action: entry.action.slice(0, 100),
            entityType: entry.entityType.slice(0, 100),
            entityId: entry.entityId && uuidPattern.test(entry.entityId) ? entry.entityId : null,
            metadata: sanitizeAuditMetadata(entry.metadata),
            ipAddress: entry.ipAddress?.slice(0, 128) ?? null,
            note: sanitizeAuditNote(entry.note),
        }).catch(() => {
            console.warn("Mail Hub audit record unavailable.");
        });
    };
}

export const recordAudit = createAuditRecorder((entry) =>
    prisma.auditLog.create({ data: entry as Parameters<typeof prisma.auditLog.create>[0]["data"] }),
);
