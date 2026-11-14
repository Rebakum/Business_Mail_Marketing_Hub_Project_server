import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMailboxAllowedHosts } from "../src/app/lib/mailboxNetwork";

test("mailbox allowlists normalize case and whitespace and support comma-separated hosts", () => {
    assert.deepEqual(
        [...parseMailboxAllowedHosts(" SMTP.GMAIL.COM , imap.gmail.com , smtp.gmail.com ")],
        ["smtp.gmail.com", "imap.gmail.com"],
    );
});

test("missing, empty, and wildcard allowlists fail closed", () => {
    assert.equal(parseMailboxAllowedHosts(undefined).size, 0);
    assert.equal(parseMailboxAllowedHosts(" , , ").size, 0);
    assert.equal(parseMailboxAllowedHosts("*.gmail.com").size, 0);
});
