import { JwtPayload, SignOptions } from "jsonwebtoken";
import ms, { StringValue } from "ms";
import { Response } from "express";
import { createToken } from "./jwt";
import { envVars } from "../config/env";
import { setCookie } from "./cookies";

const isProd = envVars.NODE_ENV === "production";

// secure+sameSite=none is required for cross-site cookies in prod (HTTPS only).
// In local dev over http, "secure" cookies get silently dropped by the browser,
// so we relax to sameSite=lax + secure=false there.
const baseCookieOptions = {
    httpOnly: true,
    secure: isProd,
    sameSite: (isProd ? "none" : "lax") as "none" | "lax",
    path: "/",
};

// ---------- create access token ----------
export const getAccessToken = (payload: JwtPayload) =>
    createToken(payload, envVars.ACCESS_TOKEN_SECRET, {
        expiresIn: envVars.ACCESS_TOKEN_EXPIRES_IN,
    } as SignOptions);

// ---------- create refresh token ----------
export const getRefreshToken = (payload: JwtPayload) =>
    createToken(payload, envVars.REFRESH_TOKEN_SECRET, {
        expiresIn: envVars.REFRESH_TOKEN_EXPIRES_IN,
    } as SignOptions);

// ---------- set access token cookie ----------
export const setAccessTokenCookie = (res: Response, token: string) => {
    setCookie(res, "accessToken", token, {
        ...baseCookieOptions,
        maxAge: ms(envVars.ACCESS_TOKEN_EXPIRES_IN as StringValue),
    });
};

// ---------- set refresh token cookie ----------
export const setRefreshTokenCookie = (res: Response, token: string) => {
    setCookie(res, "refreshToken", token, {
        ...baseCookieOptions,
        maxAge: ms(envVars.REFRESH_TOKEN_EXPIRES_IN as StringValue),
    });
};

// ---------- set better-auth session cookie ----------
// Pass the session's real maxAge (in ms) when you have it from better-auth;
// falls back to 7d only if the caller doesn't supply one.
export const setBetterAuthSessionCookie = (
    res: Response,
    token: string,
    maxAgeMs: number = ms("7d" as StringValue)
) => {
    setCookie(res, "better_auth.session_token", token, {
        ...baseCookieOptions,
        maxAge: maxAgeMs,
    });
};

export const clearAuthCookies = (res: Response) => {
    res.clearCookie("accessToken", baseCookieOptions);
    res.clearCookie("refreshToken", baseCookieOptions);
    res.clearCookie("better_auth.session_token", baseCookieOptions);
};