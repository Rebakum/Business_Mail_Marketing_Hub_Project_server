import express, { Application, Request, Response, NextFunction } from 'express';
import { randomUUID } from "node:crypto";
import status from "http-status";
import { toNodeHandler } from "better-auth/node";
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { auth } from "./app/lib/auth";
import router from './app/module/routes';
import { AppError } from "./app/errorHelpers/AppError";
import { errorHandler } from './app/middleware/globalHandlers';
import { useBodyParsers } from "./app/middleware/bodyParsers";
import { envVars } from "./app/config/env";
import { createAllowedOrigins, createOriginGuard } from "./app/lib/corsPolicy";
import { createReadinessHandler, createStartupGate, healthHandler } from "./app/lib/health";
import { prisma } from "./app/lib/prisma";


export const app: Application = express();
app.disable("x-powered-by");

let startupReady = true;
export function setStartupReady(ready: boolean): void {
    startupReady = ready;
}

app.use(createStartupGate(() => startupReady));
app.set("trust proxy", envVars.NODE_ENV === "production" ? 1 : false);

app.use((req: Request, res: Response, next: NextFunction) => {
    const suppliedId = req.get("x-request-id");
    const requestId = suppliedId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedId)
        ? suppliedId
        : randomUUID();
    req.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    next();
});

const allowedOrigins = createAllowedOrigins({
    nodeEnv: envVars.NODE_ENV,
    frontendUrl: envVars.FRONTEND_URL || "http://localhost:3000",
    configuredOrigins: envVars.CORS_ALLOWED_ORIGINS,
});

// Reject untrusted browser origins before either the Better Auth or API handlers.
app.use(createOriginGuard(allowedOrigins));
app.use(
    cors({
        origin: allowedOrigins,
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
        exposedHeaders: ["X-Request-Id"],
    }),
);

app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (req.secure) {
        res.setHeader("Strict-Transport-Security", "max-age=31536000");
    }
    next();
});

// ── Better Auth handler (must be before body parsers for raw body support) ────
app.use("/api/auth", (req: Request, _res: Response, next: NextFunction) => {
    const authPath = req.path.toLowerCase().replace(/\/+$/, "");
    if (authPath === "/sign-up" || authPath.startsWith("/sign-up/")) {
        next(new AppError(status.NOT_FOUND, "Use the personal workspace registration endpoint."));
        return;
    }
    if (authPath === "/send-verification-email") {
        next(new AppError(status.NOT_FOUND, "Use the verification email request endpoint."));
        return;
    }
    next();
});
app.all("/api/auth/*path", toNodeHandler(auth));

// ── Body / Cookie parsers ─────────────────────────────────────────────────────
useBodyParsers(app);
app.use(cookieParser()); // Required: populates req.cookies so authenticate() can read the accessToken

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/api/v1/', router);

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', healthHandler);
app.get(
    "/ready",
    createReadinessHandler(() => prisma.$queryRaw`SELECT 1`),
);

// ── Error handling ────────────────────────────────────────────────────────────
app.use((req: Request, res: Response, next: NextFunction) => {
    next(new AppError(status.NOT_FOUND, "API Route Not Found"));
});

app.use(errorHandler);
