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
        if (origin && !allowed.has(origin)) {
            res.status(403).json({
                success: false,
                error: {
                    code: "ORIGIN_NOT_ALLOWED",
                    message: "Origin is not allowed",
                },
            });
            return;
        }

        next();
    };
}
