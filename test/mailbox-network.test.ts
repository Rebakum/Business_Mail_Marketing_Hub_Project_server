import assert from "node:assert/strict";
import { test } from "node:test";
import {
    isPublicMailboxAddress,
    mailboxPortPolicy,
    normalizeMailboxHostname,
} from "../src/app/lib/mailboxNetwork";
import { MailboxConfigurationError, validateMailboxConnectionConfig } from "../src/app/lib/mailboxConfig";

test("mailbox hostnames normalize case, trailing dots, and IDNs", () => {
    assert.equal(normalizeMailboxHostname("IMAP.GMAIL.COM."), "imap.gmail.com");
    assert.equal(normalizeMailboxHostname("münich.example"), "xn--mnich-kva.example");
    assert.equal(normalizeMailboxHostname("imap.custom-domain.example"), "imap.custom-domain.example");
});

test("mailbox hostnames reject literals, local names, ambiguous encodings, and URL syntax", () => {
    for (const host of [
        "127.0.0.1",
        "2130706433",
        "0x7f000001",
        "0177.0.0.1",
        "::1",
        "localhost",
        "host.local",
        "host.internal",
        "host.localhost",
        "mail",
        "https://mail.example.com",
        "user@mail.example.com",
        "mail.example.com:993",
        "mail.example.com/path",
        " mail.example.com",
        "mail.example.com ",
        "bad\u0000.example.com",
        `${"a".repeat(64)}.example.com`,
        `${"a".repeat(250)}.example.com`,
    ]) {
        assert.equal(normalizeMailboxHostname(host), null, host);
    }
});

test("public address policy rejects special, reserved, mapped-private, and translated ranges", () => {
    for (const address of [
        "10.1.2.3",
        "172.16.0.1",
        "192.168.1.1",
        "127.0.0.1",
        "169.254.1.1",
        "169.254.169.254",
        "100.64.0.1",
        "224.0.0.1",
        "255.255.255.255",
        "0.0.0.0",
        "192.0.2.1",
        "198.51.100.1",
        "203.0.113.1",
        "198.18.0.1",
        "::",
        "::1",
        "fc00::1",
        "fe80::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "64:ff9b::a9fe:a9fe",
        "2002:7f00:1::",
    ]) {
        assert.equal(isPublicMailboxAddress(address), false, address);
    }
    assert.equal(isPublicMailboxAddress("8.8.8.8"), true);
    assert.equal(isPublicMailboxAddress("2606:4700:4700::1111"), true);
});

test("only required TLS ports and matching TLS modes are accepted", () => {
    for (const [protocol, port, secure] of [
        ["IMAP", 993, true],
        ["IMAP", 143, false],
        ["SMTP", 465, true],
        ["SMTP", 587, false],
    ] as const) {
        assert.equal(mailboxPortPolicy(protocol, port, secure), true);
    }
    for (const [protocol, port] of [
        ["IMAP", 25],
        ["SMTP", 25],
        ["IMAP", 22],
        ["SMTP", 80],
        ["IMAP", 0],
        ["SMTP", 70000],
    ] as const) {
        assert.equal(mailboxPortPolicy(protocol, port, true), false);
    }
    for (const [port, secure] of [[143, true], [993, false]] as const) {
        assert.throws(() => validateMailboxConnectionConfig({
            host: "imap.example.com",
            port,
            secure,
            username: "user@example.com",
        }), MailboxConfigurationError);
    }
});

