import assert from "node:assert/strict";
import { test } from "node:test";
import type { NextFunction, Request, Response } from "express";
import { ZodError, z } from "zod";
import { AppError } from "../src/app/errorHelpers/AppError";
import { errorHandler } from "../src/app/middleware/globalHandlers";

function invokeErrorHandler(error: unknown, path = "/test", matchedRoute = true) {
    let statusCode = 200;
    let body: unknown;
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
        baseUrl: "",
        route: matchedRoute ? { path: "/test" } : undefined,
    } as unknown as Request;

    errorHandler(error, request, response, (() => undefined) as NextFunction);
    return { statusCode, body };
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
    assert.equal(invokeErrorHandler(new AppError(401, "Unauthorized")).statusCode, 401);
    assert.equal(invokeErrorHandler(new AppError(403, "Forbidden")).statusCode, 403);
});

test("unexpected errors return generic 500 and do not expose credentials in responses or logs", () => {
    const sensitiveMessage = "password=secret token=sample-token user=person@example.invalid";
    const errorLog: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => { errorLog.push(args); };

    try {
        const result = invokeErrorHandler(new Error(sensitiveMessage), "/reset/sensitive-token/person@example.invalid", false);
        const serializedResponse = JSON.stringify(result.body);
        const serializedLog = JSON.stringify(errorLog);

        assert.equal(result.statusCode, 500);
        assert.match(serializedResponse, /Something went wrong/);
        assert.doesNotMatch(serializedResponse, /secret|sample-token|person@example\.invalid/);
        assert.doesNotMatch(serializedLog, /secret|sample-token|person@example\.invalid/);
    } finally {
        console.error = originalConsoleError;
    }
});
