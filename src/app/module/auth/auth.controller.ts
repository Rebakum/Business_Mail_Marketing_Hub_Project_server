// controllers/auth.controller.ts
import { fromNodeHeaders as betterAuthFromNodeHeaders } from "better-auth/node";

import status from "http-status";
import {
    registerUserSchema,
    resendVerificationEmailSchema,
} from "@/app/validations/registration.validation";
import { AuthService } from "./auth.service";
import { Request, Response } from "express";
import { catchAsync } from "@/app/shared/catchAsync";
import { sendResponse } from "@/app/utils/sendResponse";
import { clearAuthCookies, setAccessTokenCookie, setBetterAuthSessionCookie, setRefreshTokenCookie } from "@/app/utils/token";
import { loginUserSchema } from "@/app/validations/login.validation";
import { prisma } from "@/app/lib/prisma";
import { AppError } from "@/app/errorHelpers/AppError";
import { getCookie } from "@/app/utils/cookies";
import { tokenLifecycle } from "@/app/lib/tokenLifecycle";

export const AuthController = {
    createUser: catchAsync(async (req: Request, res: Response) => {
        const parsed = registerUserSchema.parse(req.body); // throws ZodError → handled by global error handler

        const data = await AuthService.registerSoloUser(
            parsed,
            betterAuthFromNodeHeaders(req.headers)
        );

        sendResponse(res, {
            httpStatusCode: data.created ? status.CREATED : status.OK,
            success: true,
            message: data.created
                ? "Account created. Check your email for a verification link."
                : "This email is registered but not verified. We sent a new verification link.",
            result: data,
        });
    }),

    resendVerificationEmail: catchAsync(async (req: Request, res: Response) => {
        const { email } = resendVerificationEmailSchema.parse(req.body);
        const sent = await AuthService.resendVerificationEmail(
            email,
            betterAuthFromNodeHeaders(req.headers),
        );

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: sent
                ? "This email is registered but not verified. We sent a new verification link."
                : "If an unverified account exists for this email, a verification link has been sent.",
            result: null,
        });
    }),



    // ----------------- Login ----------------
    loginUser: catchAsync(async (req, res) => {
        const parsed = loginUserSchema.parse(req.body);

        const result = await AuthService.loginUser(parsed, betterAuthFromNodeHeaders(req.headers));

        const { accessToken, refreshToken, token, ...rest } = result;

        setAccessTokenCookie(res, accessToken);
        setRefreshTokenCookie(res, refreshToken);
        setBetterAuthSessionCookie(res, token);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "User logged in successfully",
            result: rest,
        });
    }),

    // ----------------- Logout ----------------
    logout: catchAsync(async (req: Request, res: Response) => {
        clearAuthCookies(res);
        const betterAuthSessionToken = getCookie(req, "better_auth.session_token");
        if (betterAuthSessionToken) {
            await prisma.session.deleteMany({
                where: { token: betterAuthSessionToken },
            });
        }
        await tokenLifecycle.revokeFromTokens([
            { token: getCookie(req, "accessToken"), type: "access" },
            { token: getCookie(req, "refreshToken"), type: "refresh" },
        ]);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Logged out successfully",
            result: null,
        });
    }),

    refresh: catchAsync(async (req: Request, res: Response) => {
        const tokens = await AuthService.refreshTokens(getCookie(req, "refreshToken"));
        setAccessTokenCookie(res, tokens.accessToken);
        setRefreshTokenCookie(res, tokens.refreshToken);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Session refreshed successfully",
            result: null,
        });
    }),

    // ----------------- Get Me ----------------
    getMe: catchAsync(async (req: Request, res: Response) => {
        const userId = req.user?.userId;
        
        if (!userId) {
            throw new AppError(status.UNAUTHORIZED, "Unauthorized access! Please log in.");
        }

        const dbUser = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                name: true,
                email: true,
                emailVerified: true,
                accountType: true,
                platformRole: true,
                status: true,
            },
        });

        if (!dbUser || dbUser.status !== "ACTIVE") {
            throw new AppError(status.UNAUTHORIZED, "User account is suspended or deactivated.");
        }

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "User session retrieved successfully",
            result: {
                user: dbUser,
            },
        });
    }),
};