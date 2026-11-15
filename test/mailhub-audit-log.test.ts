import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuditRecorder, sanitizeAuditMetadata, sanitizeAuditNote } from "../src/app/module/mailHub/auditLog";

const organizationId = "00000000-0000-4000-8000-000000000001";
const entityId = "00000000-0000-4000-8000-000000000002";

test("audit metadata includes only ids and counts", () => {
    assert.deepEqual(sanitizeAuditMetadata({
        contactId: entityId,
        contactCount: 5,
        email: "private@example.invalid",
        token: "secret-token",
        message: "private content",
        ids: [entityId],
    }), {
        contactId: entityId,
        contactCount: 5,
        ids: [entityId],
    });
});

test("audit notes redact addresses and obvious secrets", () => {
    assert.equal(
        sanitizeAuditNote("Confirmed for person@example.invalid; token=very-secret"),
        "Confirmed for [address redacted]; [secret redacted]",
    );
});

test("audit write failure does not reject or block the primary action", async () => {
    let captured: Record<string, unknown> | undefined;
    const recorder = createAuditRecorder(async (entry) => {
        captured = entry;
        throw new Error("database details");
    });
    const previousWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...values: unknown[]) => warnings.push(values);
    try {
        assert.doesNotThrow(() => recorder({
            organizationId,
            action: "contact.updated",
            entityType: "contact",
            entityId,
            ipAddress: "127.0.0.1",
            metadata: {
                contactId: entityId,
                email: "private@example.invalid",
            },
        }));
        await new Promise((resolve) => setImmediate(resolve));
    } finally {
        console.warn = previousWarn;
    }

    assert.equal(captured?.organizationId, organizationId);
    assert.equal(captured?.entityId, entityId);
    assert.deepEqual(captured?.metadata, { contactId: entityId });
    assert.deepEqual(warnings, [["Mail Hub audit record unavailable."]]);
});
