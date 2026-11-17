import assert from "node:assert/strict";
import { test } from "node:test";
import { loadEnvVariables } from "../src/app/config/env";

function validEnvironment(): NodeJS.ProcessEnv {
    return {
        NODE_ENV: "production",
        PORT: "5000",
        DATABASE_URL: "postgresql://test:test@localhost:5432/resurpass_test",
        BETTER_AUTH_SECRET: "test-only-better-auth-secret",
        BETTER_AUTH_URL: "https://api.example.invalid",
        FRONTEND_URL: "https://app.example.invalid",
        CORS_ALLOWED_ORIGINS: "https://app.example.invalid",
        MAILHUB_ENCRYPTION_KEY: "a".repeat(64),
        MAILHUB_ENCRYPTION_KEY_VERSION: "v1",
        MAILHUB_IMAP_ALLOWED_HOSTS: "imap.example.invalid",
        MAILHUB_SMTP_ALLOWED_HOSTS: "smtp.example.invalid",
        MAILHUB_CURSOR_SIGNING_KEY: "cursor-test-key-that-is-at-least-32-bytes",
        MAILHUB_UNSUBSCRIBE_TOKEN_KEY: "c".repeat(64),
        ACCESS_TOKEN_SECRET: "test-only-access-token-secret",
        REFRESH_TOKEN_SECRET: "test-only-refresh-token-secret",
        ACCESS_TOKEN_EXPIRES_IN: "15m",
        REFRESH_TOKEN_EXPIRES_IN: "7d",
    };
}

test("valid required and Mail Hub configuration is parsed into typed values", () => {
    const config = loadEnvVariables({
        ...validEnvironment(),
        MAILHUB_ENCRYPTION_KEY: "a".repeat(64),
        MAILHUB_ENCRYPTION_KEY_VERSION: "v1",
        MAILHUB_PREVIOUS_ENCRYPTION_KEYS: JSON.stringify({ "v0": "b".repeat(64) }),
        MAILHUB_IMAP_CONNECTION_TIMEOUT: "30000",
        MAILHUB_SMTP_CONNECTION_TIMEOUT: "45000",
        MAILHUB_IMAP_ALLOWED_HOSTS: "imap.example.invalid, mail.example.invalid",
        MAILHUB_SMTP_ALLOWED_HOSTS: "smtp.example.invalid",
        MAILHUB_CURSOR_SIGNING_KEY: "cursor-test-key-that-is-at-least-32-bytes",
        MAILHUB_CAMPAIGN_WORKER_ENABLED: "false",
        MAILHUB_CAMPAIGN_WORKER_CONCURRENCY: "4",
        MAILHUB_CAMPAIGN_RATE_PER_MINUTE: "60",
        MAILHUB_UNSUBSCRIBE_TOKEN_KEY: "c".repeat(64),
        MAILHUB_PUBLIC_URL: "https://app.example.invalid",
        MAILHUB_PUBLIC_API_URL: "https://api.example.invalid",
        REDIS_URL: "redis://localhost:6379",
        MAILHUB_REDIS_URL: "",
    });

    assert.equal(config.PORT, 5000);
    assert.equal(config.MAILHUB_CAMPAIGN_WORKER_ENABLED, false);
    assert.equal(config.MAILHUB_CAMPAIGN_WORKER_CONCURRENCY, 4);
    assert.equal(config.MAILHUB_CAMPAIGN_EMAIL_PROVIDER, "smtp");
    assert.equal(config.MAILHUB_IMAP_CONNECTION_TIMEOUT, 30_000);
    assert.equal(config.MAILHUB_REDIS_URL, undefined);
    assert.equal(config.REDIS_URL, "redis://localhost:6379");
    assert.equal(config.MAILHUB_IMAP_ALLOWED_HOSTS, "imap.example.invalid,mail.example.invalid");
});

test("campaign email provider configuration accepts only explicit staging mock settings", () => {
    const config = loadEnvVariables({
        ...validEnvironment(),
        MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "mock",
        MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED: "true",
        MAILHUB_DEPLOYMENT_ENV: "staging",
    });
    assert.equal(config.MAILHUB_CAMPAIGN_EMAIL_PROVIDER, "mock");
    assert.equal(config.MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED, true);
    assert.equal(config.MAILHUB_DEPLOYMENT_ENV, "staging");
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "other" }),
        /MAILHUB_CAMPAIGN_EMAIL_PROVIDER must be smtp or mock/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_DEPLOYMENT_ENV: "production-like" }),
        /MAILHUB_DEPLOYMENT_ENV must be staging or production/,
    );
});

test("missing required variables fail with the variable name", () => {
    const environment = validEnvironment();
    delete environment.BETTER_AUTH_SECRET;
    assert.throws(() => loadEnvVariables(environment), /BETTER_AUTH_SECRET is required/);
});

test("production requires Mail Hub encryption, cursor, and unsubscribe keys at startup", () => {
    for (const variable of [
        "MAILHUB_ENCRYPTION_KEY",
        "MAILHUB_ENCRYPTION_KEY_VERSION",
        "MAILHUB_CURSOR_SIGNING_KEY",
        "MAILHUB_UNSUBSCRIBE_TOKEN_KEY",
    ]) {
        const environment = validEnvironment();
        delete environment[variable];
        assert.throws(() => loadEnvVariables(environment), new RegExp(`${variable} is required`));
    }
});

test("production supports dynamic public-host validation when optional allowlists are unset", () => {
    const environment = validEnvironment();
    delete environment.MAILHUB_IMAP_ALLOWED_HOSTS;
    delete environment.MAILHUB_SMTP_ALLOWED_HOSTS;
    const config = loadEnvVariables(environment);
    assert.equal(config.MAILHUB_IMAP_ALLOWED_HOSTS, undefined);
    assert.equal(config.MAILHUB_SMTP_ALLOWED_HOSTS, undefined);
});

test("an explicitly empty mailbox allowlist remains strict mode", () => {
    const config = loadEnvVariables({
        ...validEnvironment(),
        MAILHUB_IMAP_ALLOWED_HOSTS: "",
        MAILHUB_SMTP_ALLOWED_HOSTS: "  ",
    });
    assert.equal(config.MAILHUB_IMAP_ALLOWED_HOSTS, "");
    assert.equal(config.MAILHUB_SMTP_ALLOWED_HOSTS, "");
});

test("invalid URLs are rejected", () => {
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), FRONTEND_URL: "not-a-url" }),
        /FRONTEND_URL must be a valid (URL|origin)/,
    );
});

test("invalid numeric and boolean settings are rejected", () => {
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_CAMPAIGN_WORKER_CONCURRENCY: "0" }),
        /MAILHUB_CAMPAIGN_WORKER_CONCURRENCY must be a positive integer/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_IMAP_CONNECTION_TIMEOUT: "999" }),
        /MAILHUB_IMAP_CONNECTION_TIMEOUT must be between 1000 and 120000/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_CAMPAIGN_WORKER_ENABLED: "yes" }),
        /MAILHUB_CAMPAIGN_WORKER_ENABLED must be either/,
    );
});

test("invalid encryption, cursor, unsubscribe keys and wildcard hostnames are rejected", () => {
    assert.throws(
        () => loadEnvVariables({
            ...validEnvironment(),
            MAILHUB_ENCRYPTION_KEY: "invalid",
            MAILHUB_ENCRYPTION_KEY_VERSION: "v1",
        }),
        /MAILHUB_ENCRYPTION_KEY must be a 32-byte key/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_CURSOR_SIGNING_KEY: "short" }),
        /MAILHUB_CURSOR_SIGNING_KEY must be at least 32 bytes/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_UNSUBSCRIBE_TOKEN_KEY: "invalid" }),
        /MAILHUB_UNSUBSCRIBE_TOKEN_KEY must be a 32-byte key/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_SMTP_ALLOWED_HOSTS: "*.example.invalid" }),
        /MAILHUB_SMTP_ALLOWED_HOSTS must contain exact public DNS hostnames/,
    );
});

test("production requires HTTPS CORS origins", () => {
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), CORS_ALLOWED_ORIGINS: "" }),
        /CORS_ALLOWED_ORIGINS is required in production/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), CORS_ALLOWED_ORIGINS: "http://app.example.invalid" }),
        /must contain public HTTPS origins in production/,
    );
});

test("local campaign worker opt-in defaults off and supports development localhost origins", () => {
    const defaultConfig = loadEnvVariables(validEnvironment());
    assert.equal(defaultConfig.MAILHUB_ALLOW_LOCAL_DEV, undefined);
    assert.equal(loadEnvVariables({
        ...validEnvironment(),
        MAILHUB_ALLOW_LOCAL_DEV: "false",
    }).MAILHUB_ALLOW_LOCAL_DEV, false);

    const localConfig = loadEnvVariables({
        ...validEnvironment(),
        NODE_ENV: "development",
        MAILHUB_ALLOW_LOCAL_DEV: "true",
        MAILHUB_PUBLIC_URL: "http://localhost:3000",
        MAILHUB_PUBLIC_API_URL: "http://127.0.0.1:5000",
    });
    assert.equal(localConfig.MAILHUB_ALLOW_LOCAL_DEV, true);
});

test("production rejects the local campaign worker opt-in", () => {
    assert.throws(
        () => loadEnvVariables({
            ...validEnvironment(),
            MAILHUB_ALLOW_LOCAL_DEV: "true",
        }),
        /MAILHUB_ALLOW_LOCAL_DEV must not be enabled in production/,
    );
});
