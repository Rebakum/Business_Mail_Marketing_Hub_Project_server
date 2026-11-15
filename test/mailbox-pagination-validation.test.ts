import assert from "node:assert/strict";
import { test } from "node:test";
import { mailboxMessagesQuerySchema } from "../src/app/module/mailHub/mailbox.validation";

test("mailbox message limit defaults to 25 and accepts the 1-100 range", () => {
    assert.equal(mailboxMessagesQuerySchema.parse({}).limit, 25);
    assert.equal(mailboxMessagesQuerySchema.parse({ limit: "1" }).limit, 1);
    assert.equal(mailboxMessagesQuerySchema.parse({ limit: "100" }).limit, 100);
});

test("mailbox message limit rejects values outside the allowed integer range", () => {
    for (const limit of ["0", "101", "1.5", "not-a-number"]) {
        assert.equal(mailboxMessagesQuerySchema.safeParse({ limit }).success, false);
    }
});

test("mailbox search is trimmed, limited to 100 characters, and rejects control characters", () => {
    assert.equal(mailboxMessagesQuerySchema.parse({ q: "  sender@example.invalid  " }).q, "sender@example.invalid");
    for (const q of [" ", "x".repeat(101), "subject\nword", "subject\u007fword"]) {
        assert.equal(mailboxMessagesQuerySchema.safeParse({ q }).success, false);
    }
});
