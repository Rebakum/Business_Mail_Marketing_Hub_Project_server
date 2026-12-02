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
        MAILHUB_CURSOR_SIGNING_KEY: "cursor-test-key-that-is-at-least-32-bytes",
        MAILHUB_UNSUBSCRIBE_TOKEN_KEY: "c".repeat(64),
        ACCESS_TOKEN_SECRET: "test-only-access-token-secret",
        REFRESH_TOKEN_SECRET: "test-only-refresh-token-secret",
        ACCESS_TOKEN_EXPIRES_IN: "15m",
        REFRESH_TOKEN_EXPIRES_IN: "7d",
        CAMPAIGN_WORKER_MODE: "separate",
    };
}

test("valid required and Mail Hub configuration is parsed into typed values", () => {
    const config = loadEnvVariables({
        ...validEnvironment(),
        MAILHUB_ENCRYPTION_KEY: "a".repeat(64),
        MAILHUB_ENCRYPTION_KEY_VERSION: "v1",
        MAILHUB_PREVIOUS_ENCRYPTION_KEYS: JSON.stringify({ "v0": "b".repeat(64) }),
        MAILHUB_IMAP_CONNECTION_TIMEOUT: "30000",
        MAILHUB_SMTP_CONNECTION_TIMEOUT: "30000",
        MAILHUB_CURSOR_SIGNING_KEY: "cursor-test-key-that-is-at-least-32-bytes",
        CAMPAIGN_WORKER_MODE: "separate",
        MAILHUB_CAMPAIGN_WORKER_CONCURRENCY: "4",
        MAILHUB_CAMPAIGN_RATE_PER_MINUTE: "60",
        MAILHUB_UNSUBSCRIBE_TOKEN_KEY: "c".repeat(64),
        MAILHUB_PUBLIC_URL: "https://app.example.invalid",
        MAILHUB_PUBLIC_API_URL: "https://api.example.invalid",
        REDIS_URL: "redis://localhost:6379",
        MAILHUB_REDIS_URL: "",
    });

    assert.equal(config.PORT, 5000);
    assert.equal(config.CAMPAIGN_WORKER_MODE, "separate");
    assert.equal(config.MAILHUB_CAMPAIGN_WORKER_CONCURRENCY, 4);
    assert.equal(config.MAILHUB_CAMPAIGN_EMAIL_PROVIDER, "smtp");
    assert.equal(config.MAILHUB_IMAP_CONNECTION_TIMEOUT, 30_000);
    assert.equal(config.MAILHUB_REDIS_URL, undefined);
    assert.equal(config.REDIS_URL, "redis://localhost:6379");
    assert.equal(config.MAILHUB_SMTP_CONNECTION_TIMEOUT, 30_000);
    assert.equal(config.MAILHUB_DEFAULT_DAILY_SEND_LIMIT, 100);
    assert.equal(config.MAILHUB_DEFAULT_RATE_PER_MINUTE, 5);
    assert.equal(config.MAILHUB_DEFAULT_DIRECT_SEND_DAILY_LIMIT, 25);
    assert.equal(config.MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES, 4_320);
});

test("likely-delivered threshold accepts positive integers and defaults when missing or invalid", () => {
    assert.equal(loadEnvVariables({
        ...validEnvironment(),
        MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES: "10",
    }).MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES, 10);
    for (const value of ["0", "-1", "1.5", "invalid", "9007199254740992"]) {
        assert.equal(loadEnvVariables({
            ...validEnvironment(),
            MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES: value,
        }).MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES, 4_320);
    }
    assert.equal(loadEnvVariables(validEnvironment()).MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES, 4_320);
});

test("production requires a separate worker while development can use embedded mode", () => {
    const production = loadEnvVariables(validEnvironment());
    assert.equal(production.CAMPAIGN_WORKER_MODE, "separate");
    assert.equal(production.MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION, false);
    for (const mode of [undefined, "embedded", "off"]) {
        const environment = validEnvironment();
        if (mode === undefined) delete environment.CAMPAIGN_WORKER_MODE;
        else environment.CAMPAIGN_WORKER_MODE = mode;
        assert.throws(
            () => loadEnvVariables(environment),
            /CAMPAIGN_WORKER_MODE must be separate in production.*MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION/,
        );
    }

    const development = loadEnvVariables({
        ...validEnvironment(),
        NODE_ENV: "development",
        CAMPAIGN_WORKER_MODE: "embedded",
        DATABASE_URL: "postgresql://test:test@localhost:5432/resurpass_test",
        BETTER_AUTH_URL: "http://localhost:5000",
        FRONTEND_URL: "http://localhost:3000",
        CORS_ALLOWED_ORIGINS: "http://localhost:3000",
    });
    assert.equal(development.CAMPAIGN_WORKER_MODE, "embedded");
});

test("production embedded worker requires explicit opt-in and warns when enabled", () => {
    const embeddedProduction = {
        ...validEnvironment(),
        CAMPAIGN_WORKER_MODE: "embedded",
    };
    assert.throws(
        () => loadEnvVariables(embeddedProduction),
        /CAMPAIGN_WORKER_MODE must be separate in production.*MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION/,
    );
    assert.throws(
        () => loadEnvVariables({
            ...embeddedProduction,
            MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION: "yes",
        }),
        /CAMPAIGN_WORKER_MODE must be separate in production.*MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION/,
    );

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => warnings.push(String(message));
    try {
        const config = loadEnvVariables({
            ...embeddedProduction,
            MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION: "true",
        });
        assert.equal(config.CAMPAIGN_WORKER_MODE, "embedded");
        assert.equal(config.MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION, true);
    } finally {
        console.warn = originalWarn;
    }
    assert.deepEqual(warnings, ["Embedded worker in production: use a single instance only"]);
});

test("invalid embedded-worker opt-in values default to false without changing development behavior", () => {
    const production = loadEnvVariables({
        ...validEnvironment(),
        MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION: "enabled",
    });
    assert.equal(production.MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION, false);

    const development = loadEnvVariables({
        ...validEnvironment(),
        NODE_ENV: "development",
        CAMPAIGN_WORKER_MODE: "embedded",
        MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION: "enabled",
        DATABASE_URL: "postgresql://test:test@localhost:5432/resurpass_test",
        BETTER_AUTH_URL: "http://localhost:5000",
        FRONTEND_URL: "http://localhost:3000",
        CORS_ALLOWED_ORIGINS: "http://localhost:3000",
    });
    assert.equal(development.CAMPAIGN_WORKER_MODE, "embedded");
    assert.equal(development.MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION, false);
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

test("port defaults locally and validates the platform-assigned value", () => {
    const environment = validEnvironment();
    delete environment.PORT;
    assert.equal(loadEnvVariables(environment).PORT, 5000);
    assert.equal(loadEnvVariables({ ...environment, PORT: "43127" }).PORT, 43127);
    assert.throws(
        () => loadEnvVariables({ ...environment, PORT: "invalid" }),
        /PORT must be a positive integer/,
    );
    assert.throws(
        () => loadEnvVariables({ ...environment, PORT: "65536" }),
        /PORT must be a positive integer within its supported range/,
    );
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
        /MAILHUB_IMAP_CONNECTION_TIMEOUT must be between 1000 and 30000/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), CAMPAIGN_WORKER_MODE: "yes" }),
        /CAMPAIGN_WORKER_MODE must be embedded, separate, or off/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), MAILHUB_DEFAULT_RATE_PER_MINUTE: "601" }),
        /MAILHUB_DEFAULT_RATE_PER_MINUTE must be a positive integer/,
    );
    assert.throws(
        () => loadEnvVariables({ ...validEnvironment(), AUTH_SMTP_HOST: "smtp.example.invalid" }),
        /AUTH_SMTP_\* and AUTH_EMAIL_FROM must be configured together/,
    );
});

test("invalid encryption, cursor, and unsubscribe keys are rejected", () => {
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
