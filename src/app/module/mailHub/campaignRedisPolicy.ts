const REDIS_CONNECTION_ERROR_CODES = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ENOTFOUND",
]);

export function isRedisUnavailableError(error: unknown, seen = new Set<object>()): boolean {
    if (!error || typeof error !== "object" || seen.has(error)) return false;
    seen.add(error);

    const candidate = error as {
        code?: unknown;
        cause?: unknown;
        errors?: unknown;
    };
    if (typeof candidate.code === "string" && REDIS_CONNECTION_ERROR_CODES.has(candidate.code)) {
        return true;
    }
    if (Array.isArray(candidate.errors) && candidate.errors.some((nested) =>
        isRedisUnavailableError(nested, seen)
    )) {
        return true;
    }
    return isRedisUnavailableError(candidate.cause, seen);
}

export function campaignRedisRetryDelay(attempt: number): number {
    const exponent = Math.max(0, Math.min(5, Math.floor(attempt) - 1));
    return Math.min(1_000 * 2 ** exponent, 30_000);
}

export function createRedisUnavailableReporter(
    environment: string,
    logger: Pick<Console, "warn">,
): {
    report: (error: unknown) => boolean;
    markReady: () => void;
} {
    let warningLogged = false;
    return {
        report(error) {
            if (environment !== "development" || !isRedisUnavailableError(error)) return false;
            if (!warningLogged) {
                logger.warn("Redis unavailable, queue/worker features disabled");
                warningLogged = true;
            }
            return true;
        },
        markReady() {
            warningLogged = false;
        },
    };
}
