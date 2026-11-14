import assert from "node:assert/strict";
import { test } from "node:test";
import type { Response } from "express";
import { setAccessTokenCookie, setRefreshTokenCookie } from "../src/app/utils/token";

test("production access and refresh cookies retain secure cross-site attributes", () => {
    const cookies: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
    const response = {
        cookie(name: string, value: string, options: Record<string, unknown>) {
            cookies.push({ name, value, options });
            return this;
        },
    } as unknown as Response;

    setAccessTokenCookie(response, "access-token");
    setRefreshTokenCookie(response, "refresh-token");

    assert.deepEqual(cookies.map(({ name }) => name), ["accessToken", "refreshToken"]);
    for (const { options } of cookies) {
        assert.equal(options.httpOnly, true);
        assert.equal(options.secure, true);
        assert.equal(options.sameSite, "none");
        assert.equal(options.path, "/");
        assert.ok(Number(options.maxAge) > 0);
    }
    assert.ok(Number(cookies[1].options.maxAge) > Number(cookies[0].options.maxAge));
});
