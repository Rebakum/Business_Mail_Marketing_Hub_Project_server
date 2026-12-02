import dotenv from "dotenv";

dotenv.config();

export type NodeEnvironment = "development" | "test" | "production";
export type CampaignWorkerMode = "embedded" | "separate" | "off";

export interface EnvConfig {
    NODE_ENV: NodeEnvironment;
    PORT: number;
    DATABASE_URL: string;
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL: string;
    FRONTEND_URL: string;
    CORS_ALLOWED_ORIGINS?: string;
    SUPER_ADMIN_EMAIL?: string;
    SUPER_ADMIN_PASSWORD?: string;
    SUPER_ADMIN_NAME?: string;
    ACCESS_TOKEN_SECRET: string;
    REFRESH_TOKEN_SECRET: string;
    ACCESS_TOKEN_EXPIRES_IN: string;
    REFRESH_TOKEN_EXPIRES_IN: string;
    MAILHUB_ENCRYPTION_KEY?: string;
    MAILHUB_ENCRYPTION_KEY_VERSION?: string;
    MAILHUB_PREVIOUS_ENCRYPTION_KEYS?: string;
    REDIS_URL?: string;
    MAILHUB_REDIS_URL?: string;
    MAILHUB_IMAP_CONNECTION_TIMEOUT?: number;
    MAILHUB_SMTP_CONNECTION_TIMEOUT?: number;
    MAILHUB_CURSOR_SIGNING_KEY?: string;
    MAILHUB_ALLOW_LOCAL_DEV?: boolean;
    CAMPAIGN_WORKER_MODE: CampaignWorkerMode;
    MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION: boolean;
    MAILHUB_CAMPAIGN_WORKER_CONCURRENCY?: number;
    MAILHUB_CAMPAIGN_RATE_PER_MINUTE?: number;
    MAILHUB_CAMPAIGN_EMAIL_PROVIDER: "smtp" | "mock";
    MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED?: boolean;
    MAILHUB_DEPLOYMENT_ENV?: "staging" | "production";
    MAILHUB_UNSUBSCRIBE_TOKEN_KEY?: string;
    MAILHUB_PUBLIC_URL?: string;
    MAILHUB_PUBLIC_API_URL?: string;
    MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES: number;
    MAILHUB_DEFAULT_DAILY_SEND_LIMIT: number;
    MAILHUB_DEFAULT_RATE_PER_MINUTE: number;
    MAILHUB_DEFAULT_DIRECT_SEND_DAILY_LIMIT: number;
    MAILHUB_CAMPAIGN_RETRY_DELAYS_MS?: readonly number[];
    MAILHUB_CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS?: number;
    MAILHUB_CAMPAIGN_MAILBOX_AUTH_BREAKER_THRESHOLD?: number;
    MAILHUB_BOUNCE_POLLING_ENABLED: boolean;
    MAILHUB_BOUNCE_POLL_INTERVAL_MS: number;
    AUTH_SMTP_HOST?: string;
    AUTH_SMTP_PORT?: number;
    AUTH_SMTP_SECURE?: boolean;
    AUTH_SMTP_USERNAME?: string;
    AUTH_SMTP_PASSWORD?: string;
    AUTH_EMAIL_FROM?: string;
}

type Environment = NodeJS.ProcessEnv;

const REQUIRED_VARIABLES = [
    "NODE_ENV",
    "DATABASE_URL",
    "BETTER_AUTH_SECRET",
    "BETTER_AUTH_URL",
    "FRONTEND_URL",
    "ACCESS_TOKEN_SECRET",
    "REFRESH_TOKEN_SECRET",
    "ACCESS_TOKEN_EXPIRES_IN",
    "REFRESH_TOKEN_EXPIRES_IN",
] as const;

const HEX_32_BYTE_KEY = /^[0-9a-fA-F]{64}$/;
const KEY_VERSION = /^[a-zA-Z0-9._-]{1,64}$/;

function isNodeEnvironment(value: string): value is NodeEnvironment {
    return value === "development" || value === "test" || value === "production";
}

function isCampaignWorkerMode(value: string): value is CampaignWorkerMode {
    return value === "embedded" || value === "separate" || value === "off";
}

function isDeploymentEnvironment(value: string): value is "staging" | "production" {
    return value === "staging" || value === "production";
}

function requiredValue(environment: Environment, name: string): string {
    const value = environment[name]?.trim();
    if (!value) {
        throw new Error(`Environment variable ${name} is required but not set.`);
    }
    return value;
}

function optionalValue(environment: Environment, name: string): string | undefined {
    const value = environment[name]?.trim();
    return value || undefined;
}

function positiveInteger(
    environment: Environment,
    name: string,
    options: { maximum?: number; minimum?: number } = {},
): number | undefined {
    const value = optionalValue(environment, name);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) {
        throw new Error(`Environment variable ${name} must be a positive integer.`);
    }
    const parsed = Number(value);
    if (
        !Number.isSafeInteger(parsed) ||
        parsed < (options.minimum ?? 1) ||
        (options.maximum !== undefined && parsed > options.maximum)
    ) {
        throw new Error(`Environment variable ${name} must be a positive integer within its supported range.`);
    }
    return parsed;
}

function optionalRetryDelays(environment: Environment): readonly number[] | undefined {
    const value = optionalValue(environment, "MAILHUB_CAMPAIGN_RETRY_DELAYS_MS");
    if (!value) return undefined;
    const parsed = value.split(",").map((entry) => Number(entry.trim()));
    if (
        parsed.length !== 3 ||
        parsed.some((entry) => !Number.isSafeInteger(entry) || entry < 1_000 || entry > 86_400_000)
    ) {
        throw new Error("Environment variable MAILHUB_CAMPAIGN_RETRY_DELAYS_MS must contain three positive millisecond values.");
    }
    return parsed as readonly number[];
}

function validateUrl(
    name: string,
    value: string | undefined,
    protocols: readonly string[],
    requireOrigin = false,
    allowCredentials = false,
): string | undefined {
    if (!value) return undefined;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new Error(`Environment variable ${name} must be a valid URL.`);
    }
    if (
        !protocols.includes(url.protocol) ||
        !url.hostname ||
        (!allowCredentials && (url.username || url.password)) ||
        (requireOrigin && (url.pathname !== "/" || url.search || url.hash))
    ) {
        throw new Error(`Environment variable ${name} must be a valid ${requireOrigin ? "origin" : "URL"}.`);
    }
    return value;
}

function validateHexKey(name: string, value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    if (!HEX_32_BYTE_KEY.test(value)) {
        throw new Error(`Environment variable ${name} must be a 32-byte key encoded as 64 hexadecimal characters.`);
    }
    return value;
}

function validatePreviousEncryptionKeys(value: string | undefined): string | undefined {
    if (!value) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        throw new Error("Environment variable MAILHUB_PREVIOUS_ENCRYPTION_KEYS must be a JSON object.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Environment variable MAILHUB_PREVIOUS_ENCRYPTION_KEYS must be a JSON object.");
    }
    for (const [version, key] of Object.entries(parsed)) {
        if (!KEY_VERSION.test(version) || typeof key !== "string" || !HEX_32_BYTE_KEY.test(key)) {
            throw new Error("Environment variable MAILHUB_PREVIOUS_ENCRYPTION_KEYS contains an invalid key entry.");
        }
    }
    return value;
}

function validateOrigins(name: string, value: string | undefined, nodeEnvironment: NodeEnvironment): string | undefined {
    if (!value) return undefined;
    const origins = value.split(",").map((origin) => origin.trim());
    if (origins.some((origin) => !origin)) {
        throw new Error(`Environment variable ${name} must be a comma-separated list of origins.`);
    }
    for (const origin of origins) {
        validateUrl(name, origin, ["http:", "https:"], true);
        const parsed = new URL(origin);
        if (parsed.origin !== origin) {
            throw new Error(`Environment variable ${name} entries must not include trailing slashes or paths.`);
        }
        if (
            nodeEnvironment === "production" &&
            (parsed.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))
        ) {
            throw new Error(`Environment variable ${name} must contain public HTTPS origins in production.`);
        }
    }
    return [...new Set(origins)].join(",");
}

function optionalBoolean(environment: Environment, name: string): boolean | undefined {
    const value = optionalValue(environment, name);
    if (value === undefined) return undefined;
    if (value !== "true" && value !== "false") {
        throw new Error(`Environment variable ${name} must be either "true" or "false".`);
    }
    return value === "true";
}

export function loadEnvVariables(environment: Environment = process.env): EnvConfig {
    for (const name of REQUIRED_VARIABLES) requiredValue(environment, name);

    const nodeEnvironment = requiredValue(environment, "NODE_ENV");
    if (!isNodeEnvironment(nodeEnvironment)) {
        throw new Error("Environment variable NODE_ENV must be development, test, or production.");
    }
    const allowLocalDev = optionalBoolean(environment, "MAILHUB_ALLOW_LOCAL_DEV");
    if (nodeEnvironment === "production" && allowLocalDev) {
        throw new Error("MAILHUB_ALLOW_LOCAL_DEV must not be enabled in production.");
    }

    const port = positiveInteger(environment, "PORT", { maximum: 65_535 }) ?? 5000;

    const databaseUrl = requiredValue(environment, "DATABASE_URL");
    validateUrl("DATABASE_URL", databaseUrl, ["postgres:", "postgresql:"], false, true);

    const betterAuthUrl = requiredValue(environment, "BETTER_AUTH_URL");
    validateUrl("BETTER_AUTH_URL", betterAuthUrl, ["http:", "https:"]);
    const frontendUrl = requiredValue(environment, "FRONTEND_URL");
    validateUrl("FRONTEND_URL", frontendUrl, ["http:", "https:"], true);
    if (new URL(frontendUrl).origin !== frontendUrl) {
        throw new Error("Environment variable FRONTEND_URL must not include a path or trailing slash.");
    }

    const corsAllowedOrigins = optionalValue(environment, "CORS_ALLOWED_ORIGINS");
    if (nodeEnvironment === "production" && !corsAllowedOrigins) {
        throw new Error("CORS_ALLOWED_ORIGINS is required in production.");
    }
    if (nodeEnvironment === "production") {
        for (const name of [
            "MAILHUB_ENCRYPTION_KEY",
            "MAILHUB_ENCRYPTION_KEY_VERSION",
            "MAILHUB_CURSOR_SIGNING_KEY",
            "MAILHUB_UNSUBSCRIBE_TOKEN_KEY",
        ]) {
            requiredValue(environment, name);
        }
    }

    const encryptionKey = validateHexKey(
        "MAILHUB_ENCRYPTION_KEY",
        optionalValue(environment, "MAILHUB_ENCRYPTION_KEY"),
    );
    const encryptionKeyVersion = optionalValue(environment, "MAILHUB_ENCRYPTION_KEY_VERSION");
    if (encryptionKeyVersion && !KEY_VERSION.test(encryptionKeyVersion)) {
        throw new Error("Environment variable MAILHUB_ENCRYPTION_KEY_VERSION has an invalid format.");
    }
    if (encryptionKey !== undefined && encryptionKeyVersion === undefined) {
        throw new Error("MAILHUB_ENCRYPTION_KEY_VERSION is required when MAILHUB_ENCRYPTION_KEY is set.");
    }

    const previousEncryptionKeys = validatePreviousEncryptionKeys(
        optionalValue(environment, "MAILHUB_PREVIOUS_ENCRYPTION_KEYS"),
    );
    if (previousEncryptionKeys && (!encryptionKey || !encryptionKeyVersion)) {
        throw new Error("MAILHUB_PREVIOUS_ENCRYPTION_KEYS requires an active mailbox encryption key and version.");
    }
    if (previousEncryptionKeys && encryptionKeyVersion) {
        const previous = JSON.parse(previousEncryptionKeys) as Record<string, string>;
        if (Object.keys(previous).includes(encryptionKeyVersion)) {
            throw new Error("MAILHUB_PREVIOUS_ENCRYPTION_KEYS must not repeat the active key version.");
        }
    }

    const cursorSigningKey = optionalValue(environment, "MAILHUB_CURSOR_SIGNING_KEY");
    if (cursorSigningKey && Buffer.byteLength(cursorSigningKey) < 32) {
        throw new Error("Environment variable MAILHUB_CURSOR_SIGNING_KEY must be at least 32 bytes.");
    }

    const unsubscribeTokenKey = validateHexKey(
        "MAILHUB_UNSUBSCRIBE_TOKEN_KEY",
        optionalValue(environment, "MAILHUB_UNSUBSCRIBE_TOKEN_KEY"),
    );
    const publicProtocols = nodeEnvironment === "production" ? ["https:"] : ["http:", "https:"];
    const mailhubPublicUrl = validateUrl(
        "MAILHUB_PUBLIC_URL",
        optionalValue(environment, "MAILHUB_PUBLIC_URL"),
        publicProtocols,
        true,
    );
    const mailhubPublicApiUrl = validateUrl(
        "MAILHUB_PUBLIC_API_URL",
        optionalValue(environment, "MAILHUB_PUBLIC_API_URL"),
        publicProtocols,
        true,
    );

    const redisUrl = validateUrl(
        "REDIS_URL",
        optionalValue(environment, "REDIS_URL"),
        ["redis:", "rediss:"],
        false,
        true,
    );
    const mailhubRedisUrl = validateUrl(
        "MAILHUB_REDIS_URL",
        optionalValue(environment, "MAILHUB_REDIS_URL"),
        ["redis:", "rediss:"],
        false,
        true,
    );

    const workerConcurrency = positiveInteger(environment, "MAILHUB_CAMPAIGN_WORKER_CONCURRENCY", { maximum: 20 });
    const campaignRate = positiveInteger(environment, "MAILHUB_CAMPAIGN_RATE_PER_MINUTE", { maximum: 600 });
    const likelyDeliveredAfterMinutesValue = optionalValue(environment, "MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES");
    const parsedLikelyDeliveredAfterMinutes = likelyDeliveredAfterMinutesValue &&
        /^\d+$/.test(likelyDeliveredAfterMinutesValue)
        ? Number(likelyDeliveredAfterMinutesValue)
        : NaN;
    const likelyDeliveredAfterMinutes = Number.isSafeInteger(parsedLikelyDeliveredAfterMinutes) &&
        parsedLikelyDeliveredAfterMinutes > 0
        ? parsedLikelyDeliveredAfterMinutes
        : 4_320;
    const campaignWorkerMode = optionalValue(environment, "CAMPAIGN_WORKER_MODE") ?? "embedded";
    if (!isCampaignWorkerMode(campaignWorkerMode)) {
        throw new Error("Environment variable CAMPAIGN_WORKER_MODE must be embedded, separate, or off.");
    }
    const allowEmbeddedWorkerInProduction =
        optionalValue(environment, "MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION") === "true";
    if (
        nodeEnvironment === "production" &&
        campaignWorkerMode !== "separate" &&
        !(campaignWorkerMode === "embedded" && allowEmbeddedWorkerInProduction)
    ) {
        throw new Error(
            "Environment variable CAMPAIGN_WORKER_MODE must be separate in production. " +
            "Set MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION=true to allow embedded mode.",
        );
    }
    const campaignEmailProvider = optionalValue(environment, "MAILHUB_CAMPAIGN_EMAIL_PROVIDER");
    const deploymentEnvironment = optionalValue(environment, "MAILHUB_DEPLOYMENT_ENV");
    let parsedDeploymentEnvironment: "staging" | "production" | undefined = undefined;
    if (campaignEmailProvider && campaignEmailProvider !== "smtp" && campaignEmailProvider !== "mock") {
        throw new Error("Environment variable MAILHUB_CAMPAIGN_EMAIL_PROVIDER must be smtp or mock.");
    }
    if (deploymentEnvironment && isDeploymentEnvironment(deploymentEnvironment)) {
        parsedDeploymentEnvironment = deploymentEnvironment;
    } else if (deploymentEnvironment) {
        throw new Error("Environment variable MAILHUB_DEPLOYMENT_ENV must be staging or production.");
    }
    const imapTimeout = positiveInteger(environment, "MAILHUB_IMAP_CONNECTION_TIMEOUT", { maximum: 30_000 });
    const smtpTimeout = positiveInteger(environment, "MAILHUB_SMTP_CONNECTION_TIMEOUT", { maximum: 30_000 });
    if (imapTimeout !== undefined && imapTimeout < 1_000) {
        throw new Error("Environment variable MAILHUB_IMAP_CONNECTION_TIMEOUT must be between 1000 and 30000.");
    }
    if (smtpTimeout !== undefined && smtpTimeout < 1_000) {
        throw new Error("Environment variable MAILHUB_SMTP_CONNECTION_TIMEOUT must be between 1000 and 30000.");
    }
    const defaultDailySendLimit = positiveInteger(environment, "MAILHUB_DEFAULT_DAILY_SEND_LIMIT", { maximum: 1_000_000 }) ?? 100;
    const defaultRatePerMinute = positiveInteger(environment, "MAILHUB_DEFAULT_RATE_PER_MINUTE", { maximum: 600 }) ?? 5;
    const defaultDirectSendDailyLimit = positiveInteger(environment, "MAILHUB_DEFAULT_DIRECT_SEND_DAILY_LIMIT", { maximum: 1_000_000 }) ?? 25;
    const campaignRetryDelays = optionalRetryDelays(environment);
    const campaignRateLimitRetryDelay = positiveInteger(
        environment,
        "MAILHUB_CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS",
        { minimum: 1_000, maximum: 86_400_000 },
    );
    const campaignMailboxAuthBreakerThreshold = positiveInteger(
        environment,
        "MAILHUB_CAMPAIGN_MAILBOX_AUTH_BREAKER_THRESHOLD",
        { minimum: 2, maximum: 100 },
    );
    const bouncePollingEnabled = optionalBoolean(environment, "MAILHUB_BOUNCE_POLLING_ENABLED") ?? false;
    const bouncePollInterval = positiveInteger(
        environment,
        "MAILHUB_BOUNCE_POLL_INTERVAL_MS",
        { minimum: 1_000, maximum: 86_400_000 },
    ) ?? 300_000;
    const authSmtpHost = optionalValue(environment, "AUTH_SMTP_HOST");
    const authSmtpPort = positiveInteger(environment, "AUTH_SMTP_PORT", { maximum: 65_535 });
    const authSmtpSecure = optionalBoolean(environment, "AUTH_SMTP_SECURE");
    const authSmtpUsername = optionalValue(environment, "AUTH_SMTP_USERNAME");
    const authSmtpPassword = optionalValue(environment, "AUTH_SMTP_PASSWORD");
    const authEmailFrom = optionalValue(environment, "AUTH_EMAIL_FROM");
    const authEmailSettings = [
        authSmtpHost,
        authSmtpPort,
        authSmtpSecure,
        authSmtpUsername,
        authSmtpPassword,
        authEmailFrom,
    ];
    if (authEmailSettings.some((value) => value !== undefined) &&
        authEmailSettings.some((value) => value === undefined)) {
        throw new Error("AUTH_SMTP_* and AUTH_EMAIL_FROM must be configured together.");
    }

    const config: EnvConfig = {
        NODE_ENV: nodeEnvironment,
        PORT: port,
        DATABASE_URL: databaseUrl,
        BETTER_AUTH_SECRET: requiredValue(environment, "BETTER_AUTH_SECRET"),
        BETTER_AUTH_URL: betterAuthUrl,
        FRONTEND_URL: frontendUrl,
        CORS_ALLOWED_ORIGINS: validateOrigins("CORS_ALLOWED_ORIGINS", corsAllowedOrigins, nodeEnvironment),
        SUPER_ADMIN_EMAIL: optionalValue(environment, "SUPER_ADMIN_EMAIL"),
        SUPER_ADMIN_PASSWORD: optionalValue(environment, "SUPER_ADMIN_PASSWORD"),
        SUPER_ADMIN_NAME: optionalValue(environment, "SUPER_ADMIN_NAME"),
        ACCESS_TOKEN_SECRET: requiredValue(environment, "ACCESS_TOKEN_SECRET"),
        REFRESH_TOKEN_SECRET: requiredValue(environment, "REFRESH_TOKEN_SECRET"),
        ACCESS_TOKEN_EXPIRES_IN: requiredValue(environment, "ACCESS_TOKEN_EXPIRES_IN"),
        REFRESH_TOKEN_EXPIRES_IN: requiredValue(environment, "REFRESH_TOKEN_EXPIRES_IN"),
        MAILHUB_ENCRYPTION_KEY: encryptionKey,
        MAILHUB_ENCRYPTION_KEY_VERSION: encryptionKeyVersion,
        MAILHUB_PREVIOUS_ENCRYPTION_KEYS: previousEncryptionKeys,
        REDIS_URL: redisUrl,
        MAILHUB_REDIS_URL: mailhubRedisUrl,
        MAILHUB_IMAP_CONNECTION_TIMEOUT: imapTimeout,
        MAILHUB_SMTP_CONNECTION_TIMEOUT: smtpTimeout,
        MAILHUB_CURSOR_SIGNING_KEY: cursorSigningKey,
        MAILHUB_ALLOW_LOCAL_DEV: allowLocalDev,
        CAMPAIGN_WORKER_MODE: campaignWorkerMode,
        MAILHUB_ALLOW_EMBEDDED_WORKER_IN_PRODUCTION: allowEmbeddedWorkerInProduction,
        MAILHUB_CAMPAIGN_WORKER_CONCURRENCY: workerConcurrency,
        MAILHUB_CAMPAIGN_RATE_PER_MINUTE: campaignRate,
        MAILHUB_CAMPAIGN_EMAIL_PROVIDER: campaignEmailProvider === "mock" ? "mock" : "smtp",
        MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED: optionalBoolean(
            environment,
            "MAILHUB_CAMPAIGN_MOCK_PROVIDER_ENABLED",
        ),
        MAILHUB_DEPLOYMENT_ENV: parsedDeploymentEnvironment,
        MAILHUB_UNSUBSCRIBE_TOKEN_KEY: unsubscribeTokenKey,
        MAILHUB_PUBLIC_URL: mailhubPublicUrl,
        MAILHUB_PUBLIC_API_URL: mailhubPublicApiUrl,
        MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES: likelyDeliveredAfterMinutes,
        MAILHUB_DEFAULT_DAILY_SEND_LIMIT: defaultDailySendLimit,
        MAILHUB_DEFAULT_RATE_PER_MINUTE: defaultRatePerMinute,
        MAILHUB_DEFAULT_DIRECT_SEND_DAILY_LIMIT: defaultDirectSendDailyLimit,
        MAILHUB_CAMPAIGN_RETRY_DELAYS_MS: campaignRetryDelays,
        MAILHUB_CAMPAIGN_RATE_LIMIT_RETRY_DELAY_MS: campaignRateLimitRetryDelay,
        MAILHUB_CAMPAIGN_MAILBOX_AUTH_BREAKER_THRESHOLD: campaignMailboxAuthBreakerThreshold,
        MAILHUB_BOUNCE_POLLING_ENABLED: bouncePollingEnabled,
        MAILHUB_BOUNCE_POLL_INTERVAL_MS: bouncePollInterval,
        AUTH_SMTP_HOST: authSmtpHost,
        AUTH_SMTP_PORT: authSmtpPort,
        AUTH_SMTP_SECURE: authSmtpSecure,
        AUTH_SMTP_USERNAME: authSmtpUsername,
        AUTH_SMTP_PASSWORD: authSmtpPassword,
        AUTH_EMAIL_FROM: authEmailFrom,
    };
    if (
        nodeEnvironment === "production" &&
        campaignWorkerMode === "embedded" &&
        allowEmbeddedWorkerInProduction
    ) {
        console.warn("Embedded worker in production: use a single instance only");
    }
    return config;
}

export const envVars = loadEnvVariables();
