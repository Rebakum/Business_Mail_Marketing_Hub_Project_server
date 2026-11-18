import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthVerificationEmailSender } from "../src/app/lib/authVerificationEmail";

const config = {
    host: "smtp.example.invalid",
    port: 587,
    secure: false,
    username: "test-user",
    password: "test-password",
    from: "Resurpass <no-reply@example.invalid>",
};

test("verification email sender uses injected transport and escapes names and links", async () => {
    const sent: Array<{ host: string; to: string; subject: string; html: string }> = [];
    const sender = createAuthVerificationEmailSender(config, async (transport, message) => {
        sent.push({
            host: transport.host,
            to: message.to,
            subject: message.subject,
            html: message.html,
        });
    });

    await sender({
        user: { email: "user@example.invalid", name: "<User>" },
        url: "https://example.invalid/verify?a=1&b=2",
    });

    assert.deepEqual(sent, [{
        host: "smtp.example.invalid",
        to: "user@example.invalid",
        subject: "Verify your Resurpass email address",
        html: "<p>Hello &lt;User&gt;,</p><p>Verify your email address to activate your account:</p><p><a href=\"https://example.invalid/verify?a=1&amp;b=2\">Verify email address</a></p>",
    }]);
});

test("verification email sender fails explicitly when transport is unconfigured", async () => {
    const sender = createAuthVerificationEmailSender({});
    await assert.rejects(
        () => sender({ user: { email: "user@example.invalid", name: "User" }, url: "https://example.invalid" }),
        /transport is not configured/,
    );
});
