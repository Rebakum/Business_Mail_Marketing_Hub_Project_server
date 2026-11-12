import express, { Application, Request, Response, NextFunction } from 'express';
import { toNodeHandler } from "better-auth/node";
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { auth } from "./app/lib/auth";
import router from './app/module/routes';
import { globalErrorHandler } from './app/errorHelpers/globalHandler';
import { errorHandler } from './app/middleware/globalHandlers';
import { notFound } from './app/middleware/notFound';
import { envVars } from "./app/config/env";
import { createAllowedOrigins, createOriginGuard } from "./app/lib/corsPolicy";
import { createReadinessHandler, healthHandler } from "./app/lib/health";
import { prisma } from "./app/lib/prisma";


export const app: Application = express();
app.disable("x-powered-by");

app.set("trust proxy", envVars.NODE_ENV === "production" ? 1 : false);
const allowedOrigins = createAllowedOrigins({
    nodeEnv: envVars.NODE_ENV,
    frontendUrl: envVars.FRONTEND_URL,
    configuredOrigins: envVars.CORS_ALLOWED_ORIGINS,
});

// Reject untrusted browser origins before either the Better Auth or API handlers.
app.use(createOriginGuard(allowedOrigins));
app.use(
    cors({
        origin: allowedOrigins,
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization"],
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
app.all("/api/auth/*path", toNodeHandler(auth));

// ── Body / Cookie parsers ─────────────────────────────────────────────────────
app.use(
    "/api/v1/mail-hub/organizations/:organizationId/mailboxes/:mailboxId/send",
    express.json({ limit: "16mb" }),
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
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
    res.status(404).json({
        success: false,
        error: {
            code: "NOT_FOUND",
            message: "API Route Not Found",
        }
    });
});

app.use(errorHandler);

app.use(notFound);
