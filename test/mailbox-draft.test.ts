import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/app/errorHelpers/AppError";
import { createMailboxDraftService } from "../src/app/module/mailHub/mailboxDraft.service";
import { saveMailboxDraftSchema } from "../src/app/module/mailHub/mailbox.validation";

const organizationId = "00000000-0000-4000-8000-000000000001";
const otherOrganizationId = "00000000-0000-4000-8000-000000000002";
const mailboxId = "00000000-0000-4000-8000-000000000003";
const draftId = "00000000-0000-4000-8000-000000000004";

function draftInput(overrides: Record<string, unknown> = {}) {
    return saveMailboxDraftSchema.parse({
        to: ["recipient@example.invalid"],
        cc: ["copy@example.invalid"],
        bcc: ["blind-copy@example.invalid"],
        subject: "Draft subject",
        html: "<p>Saved body</p><script>doNotKeep()</script>",
        text: "Saved body",
        attachments: [],
        ...overrides,
    });
}

function createFixture() {
    type Draft = {
        id: string;
        organizationId: string;
        mailboxId: string;
        to: string[];
        cc: string[];
        bcc: string[];
        subject: string;
        bodyHtml: string;
        bodyText: string;
        createdAt: Date;
        updatedAt: Date;
        attachments: Array<{
            id: string;
            filename: string;
            contentType: string;
            content: Uint8Array<ArrayBuffer>;
            size: number;
        }>;
    };
    const records: Draft[] = [];
    let creates = 0;
    const service = createMailboxDraftService({
        async list(organization, mailbox) {
            return records.filter((draft) =>
                draft.organizationId === organization && draft.mailboxId === mailbox,
            );
        },
        async find(organization, mailbox, id) {
            return records.find((draft) =>
                draft.id === id && draft.organizationId === organization && draft.mailboxId === mailbox,
            ) ?? null;
        },
        async create(organization, mailbox, values) {
            creates += 1;
            const now = new Date();
            const draft: Draft = {
                id: draftId,
                organizationId: organization,
                mailboxId: mailbox,
                ...values,
                createdAt: now,
                updatedAt: now,
                attachments: (values.attachments ?? []).map((attachment, index) => ({
                    id: `attachment-${index}`,
                    ...attachment,
                })),
            };
            records.push(draft);
            return draft;
        },
        async update(organization, mailbox, id, values) {
            const index = records.findIndex((draft) =>
                draft.id === id && draft.organizationId === organization && draft.mailboxId === mailbox,
            );
            if (index < 0) return null;
            const existing = records[index];
            const updated: Draft = {
                ...existing,
                ...values,
                updatedAt: new Date(),
                attachments: values.attachments === undefined
                    ? existing.attachments
                    : values.attachments.map((attachment, attachmentIndex) => ({
                        id: `attachment-${attachmentIndex}`,
                        ...attachment,
                    })),
            };
            records[index] = updated;
            return updated;
        },
        async delete(organization, mailbox, id) {
            const index = records.findIndex((draft) =>
                draft.id === id && draft.organizationId === organization && draft.mailboxId === mailbox,
            );
            if (index < 0) return false;
            records.splice(index, 1);
            return true;
        },
    });
    return { service, records, createCount: () => creates };
}

test("saved drafts persist full fields and editing updates the same draft instead of duplicating it", async () => {
    const fixture = createFixture();
    const created = await fixture.service.create(organizationId, mailboxId, draftInput({
        attachments: [{
            filename: "note.txt",
            contentType: "text/plain",
            contentBase64: "SGVsbG8=",
        }],
    }));
    const loaded = await fixture.service.get(organizationId, mailboxId, created.id);
    assert.equal(loaded.attachments[0]?.contentBase64, "SGVsbG8=");
    const listedAttachment = created.attachments[0];
    assert.ok(listedAttachment);
    assert.equal("contentBase64" in listedAttachment, false);
    const updated = await fixture.service.update(
        organizationId,
        mailboxId,
        created.id,
        draftInput({
            to: ["updated@example.invalid"],
            subject: "Updated subject",
            html: "<p>Updated</p>",
            text: "Updated",
        }),
    );

    assert.equal(updated.id, created.id);
    assert.equal(updated.subject, "Updated subject");
    assert.deepEqual(updated.to, ["updated@example.invalid"]);
    assert.equal(updated.html, "<p>Updated</p>");
    assert.equal(updated.text, "Updated");
    assert.equal(fixture.records.length, 1);
    assert.equal(fixture.createCount(), 1);
    assert.equal((await fixture.service.list(organizationId, mailboxId)).length, 1);
});

test("draft reads, updates, and deletes are organization and mailbox scoped", async () => {
    const { service } = createFixture();
    const created = await service.create(organizationId, mailboxId, draftInput());

    await assert.rejects(() => service.get(otherOrganizationId, mailboxId, created.id), AppError);
    await assert.rejects(
        () => service.update(otherOrganizationId, mailboxId, created.id, draftInput()),
        AppError,
    );
    await assert.rejects(() => service.delete(otherOrganizationId, mailboxId, created.id), AppError);
    assert.equal((await service.get(organizationId, mailboxId, created.id)).id, created.id);
});

test("draft input rejects invalid recipients, extra fields, and oversized attachment lists", () => {
    assert.throws(() => draftInput({ to: ["not-an-email"] }));
    assert.throws(() => draftInput({ unexpected: "field" }));
    assert.throws(() => draftInput({
        attachments: Array.from({ length: 6 }, (_, index) => ({
            filename: `file-${index}.txt`,
            contentType: "text/plain",
            contentBase64: "SGVsbG8=",
        })),
    }));
});

test("draft updates preserve stored attachments when attachment bytes are omitted", async () => {
    const { service } = createFixture();
    const created = await service.create(organizationId, mailboxId, draftInput({
        attachments: [{
            filename: "note.txt",
            contentType: "text/plain",
            contentBase64: "SGVsbG8=",
        }],
    }));
    const { attachments: _attachments, ...withoutAttachments } = draftInput({
        subject: "Updated without re-uploading",
    });

    await service.update(organizationId, mailboxId, created.id, withoutAttachments);
    const loaded = await service.get(organizationId, mailboxId, created.id);
    assert.equal(loaded.attachments.length, 1);
    assert.equal(loaded.attachments[0]?.contentBase64, "SGVsbG8=");
});

test("draft and send HTML reject inline data image URIs with a clear validation message", () => {
    const html = '<p>text</p><img src="data:image/png;base64,AAAA">';
    assert.throws(
        () => draftInput({ html }),
        /Inline images are not supported\. Attach the image as a file instead\./,
    );
    assert.throws(
        () => saveMailboxDraftSchema.parse({
            to: ["recipient@example.invalid"],
            cc: [],
            bcc: [],
            subject: "Subject",
            html,
            text: "text",
        }),
        /Inline images are not supported\. Attach the image as a file instead\./,
    );
});

test("draft payload allows empty compose fields but excludes mailbox scope fields from the body", () => {
    const emptyDraft = saveMailboxDraftSchema.parse({
        to: [],
        cc: [],
        bcc: [],
        subject: "",
        html: "",
        text: "",
        attachments: [],
    });
    assert.deepEqual(emptyDraft, {
        to: [],
        cc: [],
        bcc: [],
        subject: "",
        html: "",
        text: "",
        attachments: [],
    });
    assert.throws(() => saveMailboxDraftSchema.parse({
        ...emptyDraft,
        mailboxId,
    }));
});
