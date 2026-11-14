import { NextFunction, Request, Response } from "express";
import status from "http-status";
import { AppError } from "../errorHelpers/AppError";
import { Prisma } from "../../../prisma/generated/prisma/client";
import { ZodError } from "zod";
import { envVars } from "../config/env";

const isProd = envVars.NODE_ENV === "production";

function safeSchemaIdentifier(value: unknown): string | undefined {
    return typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value)
        ? value
        : undefined;
}

function getMailHubErrorDiagnostics(error: unknown): Record<string, unknown> | undefined {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
        const metadata = error.meta as Record<string, unknown> | undefined;
        const adapter = metadata?.driverAdapterError as Record<string, unknown> | undefined;
        const cause = adapter?.cause as Record<string, unknown> | undefined;
        const table = safeSchemaIdentifier(cause?.table ?? metadata?.table);
        const column = safeSchemaIdentifier(cause?.column ?? metadata?.column_name);
        return {
            prismaCode: error.code,
            ...(safeSchemaIdentifier(metadata?.modelName) ? { model: safeSchemaIdentifier(metadata?.modelName) } : {}),
            ...(table ? { table } : {}),
            ...(column ? { column } : {}),
        };
    }

    if (error instanceof ZodError) {
        const validationFields: Array<{ field: string; code: string }> = [];
        for (const issue of error.issues) {
            if (issue.code === "unrecognized_keys") {
                validationFields.push(...issue.keys
                    .filter((key) => key === "mailboxId" || key === "organizationId")
                    .map((key) => ({ field: key, code: issue.code })));
                continue;
            }
            validationFields.push({
                field: issue.path.map(String).join("."),
                code: issue.code,
            });
        }
        return {
            validationFields,
        };
    }

    return undefined;
}

interface IErrorResponse {
    success: false;
    error: {
        code: string;
        message: string;
        details?: unknown;
    };
    stack?: string;
}

function getErrorCategory(path: string, statusCode: number): string {
    if (statusCode === 413) return "VALIDATION";
    if (path.startsWith("/api/v1/auth/") || statusCode === status.UNAUTHORIZED) {
        return "AUTHENTICATION";
    }
    if (path.startsWith("/api/v1/mail-hub/") && path.includes("/mailboxes")) {
        return "MAILBOX_CONFIGURATION";
    }
    if (statusCode >= 500) return "INTERNAL_SERVER_ERROR";
    return "REQUEST";
}

function getSafeActualPath(req: Request): string {
    const path = (typeof req.originalUrl === "string" ? req.originalUrl : req.path || "/").split("?")[0];
    return path.split("/").map((segment) => {
        if (segment.includes("@") || /^[A-Za-z0-9._~-]{32,}$/.test(segment)) return "[REDACTED]";
        return segment;
    }).join("/");
}

export function errorHandler(
    err: any,
    req: Request,
    res: Response,
    next: NextFunction
) {
    if (res.headersSent) {
        return next(err);
    }

    let statusCode: any = status.INTERNAL_SERVER_ERROR;
    let message: string = "Internal Server Error";
    let details: unknown = null;

    // ---------- Custom AppError ----------
    if (err instanceof AppError) {
        statusCode = err.statusCode;
        message = err.message;
        details = null; // message already conveys it, no need to duplicate
    }

    // ---------- Prisma Validation Error (bad query shape, missing/wrong fields) ----------
    else if (err instanceof Prisma.PrismaClientValidationError) {
        statusCode = status.BAD_REQUEST;
        message = "Invalid request data";
        // raw Prisma validation messages are verbose/internal — don't leak in prod
        details = isProd ? null : { message: err.message };
    }

    // ---------- Prisma Known Request Errors ----------
    else if (err instanceof Prisma.PrismaClientKnownRequestError) {
        switch (err.code) {
            case "P2002": {
                statusCode = status.CONFLICT;
                message = "Duplicate field value";

                const targetFields =
                    (err.meta as any)?.target ||
                    (err.meta as any)?.cause?.constraint?.fields ||
                    (err.meta as any)?.driverAdapterError?.cause?.constraint?.fields ||
                    [];

                const field = targetFields[0] || "unknown";
                details = { field, message: `${field} already exists` };
                break;
            }

            case "P2003": {
                statusCode = status.BAD_REQUEST;
                message = "Invalid reference";

                const fkField =
                    err.meta?.field_name ||
                    (err.meta?.driverAdapterError as any)?.cause?.constraint?.fields?.[0] ||
                    "unknown";

                details = {
                    field: fkField,
                    message: `${fkField} is invalid or does not exist`,
                };
                break;
            }

            case "P2025": {
                statusCode = status.NOT_FOUND;
                message = "Record not found";
                details = { message: "The requested resource does not exist" };
                break;
            }

            case "P2014": {
                statusCode = status.BAD_REQUEST;
                message = "Invalid relation data";
                details = { message: "Relation constraint violation" };
                break;
            }

            case "P2011": {
                statusCode = status.BAD_REQUEST;
                message = "Null constraint violation";

                const nullField = (err.meta as any)?.target || "unknown";
                details = {
                    field: nullField,
                    message: `${nullField} cannot be null`,
                };
                break;
            }

            case "P2000": {
                statusCode = status.BAD_REQUEST;
                message = "Input too long";

                const column = err.meta?.column_name || "field";
                details = {
                    field: column,
                    message: `${column} exceeds allowed length`,
                };
                break;
            }

            case "P2001": {
                statusCode = status.NOT_FOUND;
                message = "Record does not exist";
                details = { message: "No record found for the given query" };
                break;
            }

            case "P2021": {
                statusCode = status.INTERNAL_SERVER_ERROR;
                message = "Database schema error";
                details = isProd
                    ? null
                    : { message: "The table does not exist in the current database" };
                break;
            }

            case "P2022": {
                statusCode = status.INTERNAL_SERVER_ERROR;
                message = "Database schema error";
                details = isProd
                    ? null
                    : { message: "The column does not exist in the current database" };
                break;
            }

            default: {
                statusCode = status.BAD_REQUEST;
                message = "Database error";
                details = isProd ? null : { code: err.code, message: err.message };
            }
        }
    }

    // ---------- Prisma Initialization Error (DB unreachable, bad connection string, etc.) ----------
    else if (err instanceof Prisma.PrismaClientInitializationError) {
        statusCode = status.SERVICE_UNAVAILABLE;
        message = "Database connection error";
        details = isProd ? null : { message: err.message };
    }

    // ---------- Prisma Rust Panic (engine crash) ----------
    else if (err instanceof Prisma.PrismaClientRustPanicError) {
        statusCode = status.INTERNAL_SERVER_ERROR;
        message = "Database engine error";
        details = null; // never leak in any environment, this is an internal engine crash
    }

    // ---------- Prisma Unknown Request Error ----------
    else if (err instanceof Prisma.PrismaClientUnknownRequestError) {
        statusCode = status.INTERNAL_SERVER_ERROR;
        message = "Unknown database error";
        details = isProd ? null : { message: err.message };
    }

    // ---------- Zod Validation Error ----------
    else if (err instanceof ZodError) {
        statusCode = status.BAD_REQUEST;
        message = "Validation Error";
        details = err.issues.map((e) => ({
            field: e.path.join("."),
            message: e.message,
        }));
    }

    // ---------- Oversized JSON body ----------
    else if (err.type === "entity.too.large") {
        statusCode = 413;
        message = "The draft is too large. Remove large images or attachments.";
        details = null;
    }

    // ---------- Malformed JSON body (express.json() parse failure) ----------
    else if (err.type === "entity.parse.failed" || err instanceof SyntaxError && "body" in err) {
        statusCode = status.BAD_REQUEST;
        message = "Malformed JSON in request body";
        details = null;
    }

    // ---------- JWT Errors ----------
    else if (err.name === "TokenExpiredError") {
        statusCode = status.UNAUTHORIZED;
        message = "Session expired, please log in again";
        details = null;
    } else if (err.name === "JsonWebTokenError") {
        statusCode = status.UNAUTHORIZED;
        message = "Invalid authentication token";
        details = null;
    }

    // ---------- Fallback (unexpected / programming errors) ----------
    else {
        statusCode = err.statusCode || err.status || status.INTERNAL_SERVER_ERROR;
        message = isProd ? "Something went wrong" : err.message || "Something went wrong";
        details = null;
    }

    // ---------- Resolve statusCode string/number to integer ----------
    let finalStatusCode: number = status.INTERNAL_SERVER_ERROR;
    if (typeof statusCode === "string") {
        const parsed = parseInt(statusCode, 10);
        if (!isNaN(parsed)) {
            finalStatusCode = parsed;
        } else if ((status as any)[statusCode]) {
            finalStatusCode = (status as any)[statusCode];
        }
    } else if (typeof statusCode === "number") {
        finalStatusCode = statusCode;
    }

    // ---------- Safe error classification log ----------
    let code = "INTERNAL_SERVER_ERROR";
    if (err.type === "entity.too.large") {
        code = "PAYLOAD_TOO_LARGE";
    } else if (err.name === "ZodError" || finalStatusCode === status.BAD_REQUEST) {
        code = "VALIDATION_ERROR";
    } else if (finalStatusCode === status.UNAUTHORIZED) {
        code = "UNAUTHORIZED";
    } else if (finalStatusCode === status.FORBIDDEN) {
        code = "FORBIDDEN";
    } else if (finalStatusCode === status.NOT_FOUND) {
        code = "NOT_FOUND";
    } else if (finalStatusCode === status.CONFLICT) {
        code = "CONFLICT";
    } else if (finalStatusCode === 422) {
        code = "UNPROCESSABLE_ENTITY";
    } else if (finalStatusCode === status.SERVICE_UNAVAILABLE) {
        code = "SERVICE_UNAVAILABLE";
    } else if (finalStatusCode === status.BAD_GATEWAY) {
        code = "BAD_GATEWAY";
    } else if (finalStatusCode === status.GATEWAY_TIMEOUT) {
        code = "GATEWAY_TIMEOUT";
    }

    const actualPath = getSafeActualPath(req);
    const matchedRoute = req.route?.path
        ? `${req.mailHubBaseUrl ?? req.baseUrl}${req.route.path}`
        : null;
    const errorName = err && typeof err.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(err.name)
        ? err.name
        : "UnknownError";
    const sensitiveMessage = /\b(password|passphrase|token|secret|cookie|authorization|credential|encryption key)\b/i.test(message);
    const safeMessage = finalStatusCode >= 500 && !(err instanceof AppError) || sensitiveMessage
        ? "Request failed."
        : message;

    const mailHubDiagnostics = !isProd && actualPath.startsWith("/api/v1/mail-hub/")
        ? getMailHubErrorDiagnostics(err)
        : undefined;

    console.error({
        requestId: req.requestId ?? "unavailable",
        method: req.method,
        actualPath,
        matchedRoute,
        statusCode: finalStatusCode,
        errorName,
        errorCode: code,
        safeMessage,
        category: getErrorCategory(actualPath, finalStatusCode),
        ...(mailHubDiagnostics ? { diagnostics: mailHubDiagnostics } : {}),
    });

    const response: IErrorResponse = {
        success: false,
        error: {
            code,
            message,
            ...(details ? { details } : {})
        }
    };

    // Stack trace only ever goes out in non-prod, and only for genuinely unexpected errors
    if (!isProd && err.stack) {
        response.stack = err.stack;
    }

    res.status(finalStatusCode).json(response);
}