import assert from "node:assert/strict";
import { test } from "node:test";
import type { NextFunction, Request, Response } from "express";
import { ZodError, z } from "zod";
import { AppError } from "../src/app/errorHelpers/AppError";
import { errorHandler } from "../src/app/middleware/globalHandlers";

function invokeErrorHandler(error: unknown, path = "/test", matchedRoute = true) {
    let statusCode = 200;
    let body: unknown;
    const errorLog: unknown[][] = [];
    const response = {
        headersSent: false,
        status(code: number) {
            statusCode = code;
            return response;
        },
        json(value: unknown) {
            body = value;
            return response;
        },
    } as unknown as Response;
    const request = {
        method: "POST",
        path,
        originalUrl: path,
        requestId: "00000000-0000-4000-8000-000000000001",
        mailHubBaseUrl: "/api/v1/mail-hub",
        baseUrl: "",
        route: matchedRoute
            ? {
                path: path.includes("/test-smtp")
                    ? "/organizations/:organizationId/mailboxes/:mailboxId/test-smtp"
                    : "/test",
            }
            : undefined,
    } as unknown as Request;
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => { errorLog.push(args); };
    try {
        errorHandler(error, request, response, (() => undefined) as NextFunction);
    } finally {
        console.error = originalConsoleError;
    }
    return { statusCode, body, errorLog };
}

test("Zod validation and authorization errors map to safe client status codes", () => {
    let validationError: ZodError | undefined;
    try {
        z.string().email().parse("invalid");
    } catch (error) {
        if (error instanceof ZodError) validationError = error;
    }
    assert.ok(validationError);
    assert.equal(invokeErrorHandler(validationError).statusCode, 400);
    const unauthorized = invokeErrorHandler(new AppError(401, "Unauthorized"));
    const forbidden = invokeErrorHandler(new AppError(403, "Forbidden"));
    assert.equal(unauthorized.statusCode, 401);
    assert.equal(forbidden.statusCode, 403);
    assert.equal((unauthorized.errorLog[0]?.[0] as Record<string, unknown>).errorCode, "UNAUTHORIZED");
    assert.equal((forbidden.errorLog[0]?.[0] as Record<string, unknown>).errorCode, "FORBIDDEN");
    assert.equal(new AppError(403, "Forbidden").name, "AppError");
});

test("mailbox errors log request, route, HTTP status, safe code and safe message", () => {
    const result = invokeErrorHandler(
        new AppError(403, "SMTP server host is not allowed."),
        "/api/v1/mail-hub/organizations/org-id/mailboxes/mailbox-id/test-smtp?ignored=1",
    );
    const log = result.errorLog[0]?.[0] as Record<string, unknown>;

    assert.equal(result.statusCode, 403);
    assert.equal(log.requestId, "00000000-0000-4000-8000-000000000001");
    assert.equal(log.actualPath, "/api/v1/mail-hub/organizations/org-id/mailboxes/mailbox-id/test-smtp");
    assert.equal(log.matchedRoute, "/api/v1/mail-hub/organizations/:organizationId/mailboxes/:mailboxId/test-smtp");
    assert.equal(log.statusCode, 403);
    assert.equal(log.errorName, "AppError");
    assert.equal(log.errorCode, "FORBIDDEN");
    assert.equal(log.safeMessage, "SMTP server host is not allowed.");
    assert.equal(log.category, "MAILBOX_CONFIGURATION");
});

test("oversized Mail Hub payloads return a safe 413 validation error", () => {
    const result = invokeErrorHandler(
        Object.assign(new Error("body exceeded configured limit"), { type: "entity.too.large" }),
        "/api/v1/mail-hub/organizations/org-id/mailboxes/mailbox-id/drafts/draft-id",
        false,
    );
    const log = result.errorLog[0]?.[0] as Record<string, unknown>;
    const body = result.body as { error: { code: string; message: string } };

    assert.equal(result.statusCode, 413);
    assert.equal(body.error.code, "PAYLOAD_TOO_LARGE");
    assert.equal(body.error.message, "The draft is too large. Remove large images or attachments.");
    assert.equal(log.category, "VALIDATION");
    assert.equal(log.matchedRoute, null);
});

test("unknown errors log safely without exposing secrets or query strings", () => {
    const secretMessage = "unexpected token=secret-token-value and password=mail-secret";
    const path = `/api/v1/mail-hub/reset/${"a".repeat(48)}?token=secret-token-value`;
    const result = invokeErrorHandler(new Error(secretMessage), path, false);
    const serializedResponse = JSON.stringify(result.body);
    const serializedLog = JSON.stringify(result.errorLog);

    assert.equal(result.statusCode, 500);
    assert.match(serializedResponse, /Something went wrong/);
    assert.doesNotMatch(serializedResponse, /secret-token-value|mail-secret/);
    assert.doesNotMatch(serializedLog, /secret-token-value|mail-secret/);
    assert.doesNotMatch(serializedLog, /"actualPath".*token=/);
    assert.match(serializedLog, /"statusCode":500/);
    assert.match(serializedLog, /"errorCode":"INTERNAL_SERVER_ERROR"/);
    assert.match(serializedLog, /"safeMessage":"Request failed."/);
});
