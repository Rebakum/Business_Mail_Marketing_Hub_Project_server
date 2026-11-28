import { existsSync } from "node:fs";
import { resolve } from "node:path";

const workerTestRoot = process.env.MAILHUB_WORKER_IT_ROOT;
const databaseUrl = process.env.MAILHUB_WORKER_IT_DATABASE_URL;
const redisUrl = process.env.MAILHUB_WORKER_IT_REDIS_URL;
if (!workerTestRoot || !existsSync(workerTestRoot) || !databaseUrl || !redisUrl) {
    throw new Error("Campaign worker integration tests require isolated database, Redis, and working-directory settings.");
}

export function assertIsolatedWorkerIntegrationEndpoints(
    databaseUrl: string,
    redisUrl: string,
): void {
    const database = new URL(databaseUrl);
    const redis = new URL(redisUrl);
    if (
        !["127.0.0.1", "localhost"].includes(database.hostname) ||
        database.pathname !== "/resurpass_worker_it" ||
        !["127.0.0.1", "localhost"].includes(redis.hostname) ||
        redis.port !== "6380"
    ) {
        throw new Error("Campaign worker integration tests reject non-isolated database or Redis endpoints.");
    }
}

assertIsolatedWorkerIntegrationEndpoints(databaseUrl, redisUrl);

process.chdir(resolve(workerTestRoot));
Object.assign(process.env, {
    NODE_ENV: "development",
    PORT: "5000",
    DATABASE_URL: databaseUrl,
    BETTER_AUTH_SECRET: "worker-integration-only-better-auth-secret",
    BETTER_AUTH_URL: "http://127.0.0.1:5000",
    FRONTEND_URL: "http://127.0.0.1:3000",
    CORS_ALLOWED_ORIGINS: "http://127.0.0.1:3000",
    ACCESS_TOKEN_SECRET: "worker-integration-access-token-secret",
    REFRESH_TOKEN_SECRET: "worker-integration-refresh-token-secret",
    ACCESS_TOKEN_EXPIRES_IN: "5m",
    REFRESH_TOKEN_EXPIRES_IN: "10m",
    MAILHUB_ALLOW_LOCAL_DEV: "true",
    CAMPAIGN_WORKER_MODE: "separate",
    MAILHUB_REDIS_URL: redisUrl,
    REDIS_URL: "",
    MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "mock",
    MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED: "true",
    MAILHUB_DEPLOYMENT_ENV: "staging",
    MAILHUB_UNSUBSCRIBE_TOKEN_KEY: "11".repeat(32),
    MAILHUB_PUBLIC_URL: "https://campaign-worker-it.example.invalid",
    MAILHUB_PUBLIC_API_URL: "https://campaign-worker-it-api.example.invalid",
    MAILHUB_CAMPAIGN_RATE_PER_MINUTE: "5",
    MAILHUB_DEFAULT_DAILY_SEND_LIMIT: "100",
    MAILHUB_DEFAULT_RATE_PER_MINUTE: "5",
    MAILHUB_DEFAULT_DIRECT_SEND_DAILY_LIMIT: "25",
    MAILHUB_CAMPAIGN_RETRY_DELAYS_MS: "",
    MAILHUB_CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS: "",
    MAILHUB_CAMPAIGN_MAILBOX_AUTH_BREAKER_THRESHOLD: "",
    MAILHUB_ENCRYPTION_KEY: "",
    MAILHUB_ENCRYPTION_KEY_VERSION: "",
    MAILHUB_PREVIOUS_ENCRYPTION_KEYS: "",
    AUTH_SMTP_HOST: "",
    AUTH_SMTP_PORT: "",
    AUTH_SMTP_SECURE: "",
    AUTH_SMTP_USERNAME: "",
    AUTH_SMTP_PASSWORD: "",
    AUTH_EMAIL_FROM: "",
});
