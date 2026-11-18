import { NextFunction, Request, Response } from "express";
import { getCookie } from "../utils/cookies";
import { AppError } from "../errorHelpers/AppError";
import status from "http-status";
import { envVars } from "../config/env";
import { UserStatus } from "../../../prisma/generated/prisma/enums";
import { vefiryToken } from "../utils/jwt";
import { prisma } from "../lib/prisma";

type AuthenticatedAccount = {
    id: string;
    email: string;
    emailVerified: boolean;
    accountType: NonNullable<Express.Request["user"]>["accountType"];
    platformRole: NonNullable<Express.Request["user"]>["platformRole"];
    status: UserStatus;
    isDeleted: boolean;
};

interface AuthenticateDependencies {
    verifyToken: typeof vefiryToken;
    findUserById: (userId: string) => Promise<AuthenticatedAccount | null>;
    findSessionById: (sessionId: string) => Promise<{ id: string; expiresAt: Date } | null>;
}

export const createAuthenticateMiddleware = ({
    verifyToken,
    findUserById,
    findSessionById,
}: AuthenticateDependencies) =>
    async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
        try {
            const accessToken = getCookie(req, "accessToken");

            if (!accessToken) {
                throw new AppError(status.UNAUTHORIZED, "Unauthorized access! Please log in.");
            }

            const verified = verifyToken(accessToken, envVars.ACCESS_TOKEN_SECRET);
            if (
                !verified.success ||
                !verified.data ||
                verified.data.tokenType !== "access" ||
                typeof verified.data.userId !== "string" ||
                typeof verified.data.sessionId !== "string"
            ) {
                throw new AppError(status.UNAUTHORIZED, "Session expired or invalid. Please log in again.");
            }

            const session = await findSessionById(verified.data.sessionId);
            if (!session || session.expiresAt.getTime() <= Date.now()) {
                throw new AppError(status.UNAUTHORIZED, "Session is no longer valid. Please log in again.");
            }

            const user = await findUserById(verified.data.userId);
            if (!user || user.isDeleted || user.status !== UserStatus.ACTIVE) {
                throw new AppError(status.UNAUTHORIZED, "Session is no longer valid. Please log in again.");
            }

            req.user = {
                userId: user.id,
                email: user.email,
                emailVerified: user.emailVerified,
                accountType: user.accountType,
                platformRole: user.platformRole,
            };

            next();
        } catch (error) {
            next(error);
        }
    };

export const authenticate = createAuthenticateMiddleware({
    verifyToken: vefiryToken,
    findUserById: (userId) =>
        prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                email: true,
                emailVerified: true,
                accountType: true,
                platformRole: true,
                status: true,
                isDeleted: true,
            },
        }),
    findSessionById: (sessionId) =>
        prisma.session.findUnique({
            where: { id: sessionId },
            select: { id: true, expiresAt: true },
        }),
});