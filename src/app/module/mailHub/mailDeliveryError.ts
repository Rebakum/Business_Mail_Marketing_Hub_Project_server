export type MailDeliveryErrorCode =
    | "TRANSIENT"
    | "RATE_LIMIT"
    | "PERMANENT_RECIPIENT"
    | "MAILBOX_AUTH"
    | "CONFIG";

export interface ClassifiedMailDeliveryError {
    errorCode: MailDeliveryErrorCode;
    providerResponseCode: string | null;
    providerMessage: string;
}

export function campaignRetryDelayMs(
    errorCode: MailDeliveryErrorCode,
    attemptNumber: number,
    maxAttempts: number,
    delays: readonly number[],
    rateLimitDelay: number,
): number | null {
    if (attemptNumber >= maxAttempts) return null;
    if (errorCode === "RATE_LIMIT") return rateLimitDelay;
    if (errorCode !== "TRANSIENT" || delays.length === 0) return null;
    return delays[Math.min(Math.max(attemptNumber - 1, 0), delays.length - 1)];
}

function errorValue(error: unknown, key: string): unknown {
    if (!error || typeof error !== "object") return undefined;
    return (error as Record<string, unknown>)[key];
}

function safeString(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 200) : null;
}

export function providerResponseCode(error: unknown): string | null {
    for (const key of ["responseCode", "code", "statusCode"]) {
        const value = errorValue(error, key);
        if (typeof value === "number") return String(value);
        if (typeof value === "string" && /\b(?:421|450|451|452|530|534|535|550|551|553|554)\b/.test(value)) {
            const match = value.match(/\b\d{3}\b/);
            return match?.[0] ?? null;
        }
    }
    const response = safeString(errorValue(error, "response"));
    const match = response?.match(/\b\d{3}\b/);
    return match?.[0] ?? null;
}

export function sanitizeProviderMessage(error: unknown): string {
    let message = safeString(errorValue(error, "response"))
        ?? safeString(errorValue(error, "message"))
        ?? "Mail server delivery failed.";
    message = message
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s@]+@/gi, "$1[redacted]@")
        .replace(/(user(name)?|password|pass|token|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[address]")
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    return message.slice(0, 200) || "Mail server delivery failed.";
}

export function classifyMailDeliveryError(error: unknown): ClassifiedMailDeliveryError {
    const code = providerResponseCode(error);
    const responseCode = code ? Number(code) : null;
    const rawCode = safeString(errorValue(error, "code"))?.toUpperCase() ?? "";
    const command = safeString(errorValue(error, "command"))?.toUpperCase() ?? "";
    const message = safeString(errorValue(error, "response"))
        ?? safeString(errorValue(error, "message"))
        ?? "";
    const haystack = `${rawCode} ${command} ${message}`.toUpperCase();

    if (responseCode !== null) {
        if ([550, 551, 553, 554].includes(responseCode)) return {
            errorCode: "PERMANENT_RECIPIENT",
            providerResponseCode: code,
            providerMessage: sanitizeProviderMessage(error),
        };
        if ([530, 534, 535].includes(responseCode)) return {
            errorCode: "MAILBOX_AUTH",
            providerResponseCode: code,
            providerMessage: sanitizeProviderMessage(error),
        };
        if ([421, 450, 451, 452].includes(responseCode)) {
            const rateLimited = /QUOTA|THROTT|TOO (?:MANY|MUCH)|LIMIT|RATE|SLOW DOWN/.test(haystack);
            return {
                errorCode: rateLimited ? "RATE_LIMIT" : "TRANSIENT",
                providerResponseCode: code,
                providerMessage: sanitizeProviderMessage(error),
            };
        }
        if (responseCode >= 400 && responseCode < 500) return {
            errorCode: /QUOTA|THROTT|TOO (?:MANY|MUCH)|LIMIT|RATE|SLOW DOWN/.test(haystack)
                ? "RATE_LIMIT"
                : "TRANSIENT",
            providerResponseCode: code,
            providerMessage: sanitizeProviderMessage(error),
        };
    }

    if (/EAUTH|AUTHENTICATION|LOGIN/.test(haystack) && !/QUOTA|THROTT|RATE/.test(haystack)) return {
        errorCode: "MAILBOX_AUTH",
        providerResponseCode: code,
        providerMessage: sanitizeProviderMessage(error),
    };
    if (/\b(?:ETIMEDOUT|ESOCKET|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND)\b/.test(haystack)) {
        const temporaryDns = rawCode === "ENOTFOUND" || rawCode === "EAI_AGAIN";
        const providerCode = code;
        return {
            errorCode: /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT/.test(haystack) && temporaryDns
                || /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ESOCKET|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND/.test(haystack)
                ? "TRANSIENT"
                : "CONFIG",
            providerResponseCode: providerCode,
            providerMessage: sanitizeProviderMessage(error),
        };
    }
    if (/QUOTA|THROTT|TOO MANY|RATE LIMIT|SLOW DOWN/.test(haystack)) return {
        errorCode: "RATE_LIMIT",
        providerResponseCode: code,
        providerMessage: sanitizeProviderMessage(error),
    };
    if (/CONFIG|TLS|CERTIFICATE|NO MAILBOX|NO SMTP|SERVICE_UNAVAILABLE/.test(haystack)) return {
        errorCode: "CONFIG",
        providerResponseCode: code,
        providerMessage: sanitizeProviderMessage(error),
    };
    return {
        errorCode: "TRANSIENT",
        providerResponseCode: code,
        providerMessage: sanitizeProviderMessage(error),
    };
}
