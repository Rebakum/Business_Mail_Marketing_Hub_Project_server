import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { createAuthRateLimiter } from "../src/app/middleware/authRateLimiter";
import { getAuthRateLimitConfig } from "../src/app/lib/authRateLimitConfig";

test("development authentication limits allow more correction attempts while production protection stays strict", () => {
    assert.deepEqual(getAuthRateLimitConfig("development"), {
        login: { window: 15 * 60, max: 10 },
        registration: { window: 15 * 60, max: 10 },
        passwordReset: { window: 15 * 60, max: 10 },
        verificationEmail: { window: 15 * 60, max: 10 },
    });
    assert.deepEqual(getAuthRateLimitConfig("production"), {
        login: { window: 15 * 60, max: 5 },
        registration: { window: 60 * 60, max: 3 },
        passwordReset: { window: 60 * 60, max: 3 },
        verificationEmail: { window: 60 * 60, max: 3 },
    });
});

function responseDouble() {
    const headers = new Map<string, string>();
    let statusCode = 200;
    let body: unknown;

    const response = {
        setHeader(name: string, value: string) {
            headers.set(name.toLowerCase(), value);
            return response;
        },
        status(code: number) {
            statusCode = code;
            return response;
        },
        json(value: unknown) {
            body = value;
            return response;
        },
    } as unknown as Response;

    return { response, headers, get statusCode() { return statusCode; }, get body() { return body; } };
}

test("authentication limiter allows the configured number then returns 429 with rate-limit headers", () => {
    const limiter = createAuthRateLimiter({
        max: 2,
        windowMs: 60_000,
        message: "Too many attempts",
    });

    for (let attempt = 1; attempt <= 2; attempt += 1) {
        const res = responseDouble();
        let nextCalled = false;
        limiter(
            { ip: "192.0.2.10", socket: { remoteAddress: "192.0.2.10" } } as Request,
            res.response,
            () => { nextCalled = true; },
        );
        assert.equal(nextCalled, true);
        assert.equal(res.headers.get("ratelimit-limit"), "2");
        assert.equal(res.headers.get("ratelimit-remaining"), String(2 - attempt));
        assert.ok(Number(res.headers.get("ratelimit-reset")) > 0);
    }

    const rejected = responseDouble();
    let nextCalled = false;
    limiter(
        { ip: "192.0.2.10", socket: { remoteAddress: "192.0.2.10" } } as Request,
        rejected.response,
        () => { nextCalled = true; },
    );

    assert.equal(nextCalled, false);
    assert.equal(rejected.statusCode, 429);
    assert.equal(rejected.headers.get("ratelimit-limit"), "2");
    assert.equal(rejected.headers.get("ratelimit-remaining"), "0");
    assert.ok(Number(rejected.headers.get("retry-after")) > 0);
    assert.equal((rejected.body as { error: { code: string } }).error.code, "RATE_LIMITED");
});

test("authentication limiter keeps counters isolated by client IP", () => {
    const limiter = createAuthRateLimiter({ max: 1, windowMs: 60_000, message: "Too many attempts" });
    const firstIp = responseDouble();
    const secondIp = responseDouble();

    limiter({ ip: "192.0.2.1" } as Request, firstIp.response, () => undefined);
    limiter({ ip: "192.0.2.2" } as Request, secondIp.response, () => undefined);

    assert.equal(firstIp.statusCode, 200);
    assert.equal(secondIp.statusCode, 200);
});

test("verification limiter enforces both IP and normalized email keys", () => {
    const limiter = createAuthRateLimiter({
        max: 1,
        windowMs: 60_000,
        message: "Too many verification attempts",
        keySelectors: [
            (req) => `ip:${req.ip}`,
            (req) => {
                const body = req.body as { email?: string } | undefined;
                return body?.email ? `email:${body.email.trim().toLowerCase()}` : null;
            },
        ],
    });
    const invoke = (ip: string, email: string) => {
        const result = responseDouble();
        let nextCalled = false;
        limiter(
            { ip, body: { email } } as Request,
            result.response,
            () => { nextCalled = true; },
        );
        return { result, nextCalled };
    };

    assert.equal(invoke("192.0.2.31", "Person@example.invalid").nextCalled, true);
    const sameEmail = invoke("192.0.2.32", "person@example.invalid");
    assert.equal(sameEmail.nextCalled, false);
    assert.equal(sameEmail.result.statusCode, 429);

    const sameIp = invoke("192.0.2.31", "other@example.invalid");
    assert.equal(sameIp.nextCalled, false);
    assert.equal(sameIp.result.statusCode, 429);
});
