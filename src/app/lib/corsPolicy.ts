import { NextFunction, Request, Response } from "express";

const LOCAL_DEVELOPMENT_ORIGINS = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
];

export function parseOriginList(value: string | undefined): string[] {
    if (!value) return [];

    return [...new Set(
        value.split(",")
            .map((origin) => origin.trim())
            .filter(Boolean)
            .map(normalizeOrigin),
    )];
}

function normalizeOrigin(origin: string): string {
    let parsed: URL;
    try {
        parsed = new URL(origin);
    } catch {
        throw new Error("Trusted origins must be valid HTTP(S) origins");
    }

    if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.origin !== origin
    ) {
        throw new Error("Trusted origins must not include paths, credentials, or trailing slashes");
    }

    return parsed.origin;
}

export function createAllowedOrigins(options: {
    nodeEnv: string;
    frontendUrl: string;
    configuredOrigins?: string;
}): string[] {
    const configured = parseOriginList(options.configuredOrigins);
    if (options.nodeEnv === "production") {
        for (const origin of configured) {
            const parsed = new URL(origin);
            if (
                parsed.protocol !== "https:" ||
                parsed.hostname === "localhost" ||
                parsed.hostname === "127.0.0.1" ||
                parsed.hostname === "[::1]"
            ) {
                throw new Error("Production trusted origins must use public HTTPS origins");
            }
        }
    }

    const frontendOrigin = normalizeOrigin(options.frontendUrl);
    const origins = options.nodeEnv === "production"
        ? configured
        : [...LOCAL_DEVELOPMENT_ORIGINS, frontendOrigin, ...configured];

    return [...new Set(origins)];
}

export function createOriginGuard(allowedOrigins: readonly string[]) {
    const allowed = new Set(allowedOrigins);

    return (req: Request, res: Response, next: NextFunction): void => {
        const origin = req.get("origin");
        const referer = req.get("referer");
        const unsafeMethod = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method?.toUpperCase() ?? "GET");
        let refererOrigin: string | undefined;
        if (!origin && referer && unsafeMethod) {
            try {
                const parsed = new URL(referer);
                if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                    refererOrigin = parsed.origin;
                }
            } catch {
                refererOrigin = undefined;
            }
        }
        const publicUnsubscribeWithoutCookies =
            req.path === "/api/v1/mail-hub/unsubscribe" &&
            unsafeMethod &&
            !req.headers.cookie;
        const suppliedOrigin = origin ?? refererOrigin;
        const reject = (message: string) => {
            res.status(403).json({
                success: false,
                error: {
                    code: "ORIGIN_NOT_ALLOWED",
                    message,
                },
            });
        };
        if (origin && !allowed.has(origin)) {
            reject("Origin is not allowed");
            return;
        }
        if (!origin && referer && unsafeMethod && !allowed.has(refererOrigin ?? "")) {
            reject("Origin is not allowed");
            return;
        }
        if (
            unsafeMethod &&
            req.headers.cookie &&
            !suppliedOrigin &&
            !publicUnsubscribeWithoutCookies
        ) {
            reject("Origin or Referer is required for cookie-authenticated changes");
            return;
        }

        next();
    };
}
