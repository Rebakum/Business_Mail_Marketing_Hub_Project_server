import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { JwtPayload } from "jsonwebtoken";
import ms, { StringValue } from "ms";
import { UserStatus } from "../../../prisma/generated/prisma/enums";
import { AppError } from "../errorHelpers/AppError";
import { envVars } from "../config/env";
import { prisma } from "./prisma";
import { createToken, vefiryToken } from "../utils/jwt";

const REFRESH_GRANT_PREFIX = "custom-refresh:";

interface TokenAccount {
    id: string;
    email: string;
    accountType: "STAFF" | "CUSTOMER";
    platformRole: "SUPER_ADMIN" | "EXECUTIVE_ADMIN" | "EMPLOYEE" | null;
    status: UserStatus;
    isDeleted: boolean;
}

interface SessionRecord {
    id: string;
    expiresAt: Date;
    user: TokenAccount;
}

interface RefreshGrant {
    id: string;
    value: string;
    expiresAt: Date;
}

interface TokenLifecycleDependencies {
    findSession: (sessionId: string) => Promise<SessionRecord | null>;
    findGrant: (sessionId: string) => Promise<RefreshGrant | null>;
    createGrant: (sessionId: string, value: string, expiresAt: Date) => Promise<void>;
    rotateGrant: (
        grantId: string,
        oldValue: string,
        newValue: string,
        expiresAt: Date,
    ) => Promise<boolean>;
    revokeSession: (sessionId: string) => Promise<void>;
    accessSecret: string;
    refreshSecret: string;
    accessExpiresIn: string;
    refreshExpiresIn: string;
    now?: () => number;
};

export interface TokenPair {
    accessToken: string;
    refreshToken: string;
}

function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

function tokensMatch(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left, "hex");
    const rightBuffer = Buffer.from(right, "hex");
    return leftBuffer.length === rightBuffer.length &&
        timingSafeEqual(leftBuffer, rightBuffer);
}

function expiresAt(now: number, duration: string, sessionExpiresAt: Date): Date {
    const durationMs = ms(duration as StringValue);
    if (durationMs === undefined || durationMs <= 0) {
        throw new Error("Refresh token expiration is not configured correctly");
    }

    return new Date(Math.min(now + durationMs, sessionExpiresAt.getTime()));
}

function unauthorized(): AppError {
    return new AppError(401, "Session expired or invalid. Please log in again.");
}

function isActiveAccount(account: TokenAccount): boolean {
    return !account.isDeleted && account.status === UserStatus.ACTIVE;
}

function tokenClaims(
    account: TokenAccount,
    sessionId: string,
    tokenType: "access" | "refresh",
): JwtPayload {
    return {
        userId: account.id,
        email: account.email,
        accountType: account.accountType,
        platformRole: account.platformRole,
        sessionId,
        tokenType,
        jti: randomUUID(),
    };
}

export function createTokenLifecycle(dependencies: TokenLifecycleDependencies) {
    const now = dependencies.now ?? Date.now;
    const sign = (account: TokenAccount, sessionId: string): TokenPair => ({
        accessToken: createToken(
            tokenClaims(account, sessionId, "access"),
            dependencies.accessSecret,
            { expiresIn: dependencies.accessExpiresIn as StringValue, algorithm: "HS256" },
        ),
        refreshToken: createToken(
            tokenClaims(account, sessionId, "refresh"),
            dependencies.refreshSecret,
            { expiresIn: dependencies.refreshExpiresIn as StringValue, algorithm: "HS256" },
        ),
    });

    const readRefreshClaims = (token: string): JwtPayload | null => {
        const verified = vefiryToken(token, dependencies.refreshSecret);
        if (
            !verified.success ||
            verified.data.tokenType !== "refresh" ||
            typeof verified.data.sessionId !== "string" ||
            typeof verified.data.userId !== "string" ||
            typeof verified.data.jti !== "string"
        ) {
            return null;
        }
        return verified.data;
    };

    return {
        async issue(sessionId: string): Promise<TokenPair> {
            const session = await dependencies.findSession(sessionId);
            if (!session || session.expiresAt.getTime() <= now() || !isActiveAccount(session.user)) {
                throw unauthorized();
            }

            const pair = sign(session.user, session.id);
            await dependencies.createGrant(
                session.id,
                hashToken(pair.refreshToken),
                expiresAt(now(), dependencies.refreshExpiresIn, session.expiresAt),
            );
            return pair;
        },

        async refresh(token: string): Promise<TokenPair> {
            const claims = readRefreshClaims(token);
            if (!claims) throw unauthorized();

            const session = await dependencies.findSession(claims.sessionId as string);
            if (
                !session ||
                session.user.id !== claims.userId ||
                session.expiresAt.getTime() <= now() ||
                !isActiveAccount(session.user)
            ) {
                throw unauthorized();
            }

            const grant = await dependencies.findGrant(session.id);
            if (!grant || grant.expiresAt.getTime() <= now()) throw unauthorized();

            const previousHash = hashToken(token);
            if (!tokensMatch(grant.value, previousHash)) {
                await dependencies.revokeSession(session.id);
                throw unauthorized();
            }

            const pair = sign(session.user, session.id);
            const rotated = await dependencies.rotateGrant(
                grant.id,
                grant.value,
                hashToken(pair.refreshToken),
                expiresAt(now(), dependencies.refreshExpiresIn, session.expiresAt),
            );
            if (!rotated) {
                await dependencies.revokeSession(session.id);
                throw unauthorized();
            }

            return pair;
        },

        async revokeFromTokens(tokens: Array<{ token: string | undefined; type: "access" | "refresh" }>) {
            const sessionIds = new Set<string>();
            for (const { token, type } of tokens) {
                if (!token) continue;
                const secret = type === "access" ? dependencies.accessSecret : dependencies.refreshSecret;
                const verified = vefiryToken(token, secret);
                if (
                    verified.success &&
                    verified.data.tokenType === type &&
                    typeof verified.data.sessionId === "string"
                ) {
                    sessionIds.add(verified.data.sessionId);
                }
            }

            await Promise.all([...sessionIds].map((sessionId) => dependencies.revokeSession(sessionId)));
        },
    };
}

export const tokenLifecycle = createTokenLifecycle({
    accessSecret: envVars.ACCESS_TOKEN_SECRET,
    refreshSecret: envVars.REFRESH_TOKEN_SECRET,
    accessExpiresIn: envVars.ACCESS_TOKEN_EXPIRES_IN,
    refreshExpiresIn: envVars.REFRESH_TOKEN_EXPIRES_IN,
    findSession: (sessionId) =>
        prisma.session.findUnique({
            where: { id: sessionId },
            select: {
                id: true,
                expiresAt: true,
                user: {
                    select: {
                        id: true,
                        email: true,
                        accountType: true,
                        platformRole: true,
                        status: true,
                        isDeleted: true,
                    },
                },
            },
        }),
    findGrant: (sessionId) =>
        prisma.verification.findFirst({
            where: { identifier: `${REFRESH_GRANT_PREFIX}${sessionId}` },
            select: { id: true, value: true, expiresAt: true },
        }),
    createGrant: async (sessionId, value, expiresAtValue) => {
        await prisma.verification.create({
            data: {
                identifier: `${REFRESH_GRANT_PREFIX}${sessionId}`,
                value,
                expiresAt: expiresAtValue,
            },
        });
    },
    rotateGrant: async (grantId, oldValue, newValue, expiresAtValue) => {
        const result = await prisma.verification.updateMany({
            where: { id: grantId, value: oldValue },
            data: { value: newValue, expiresAt: expiresAtValue },
        });
        return result.count === 1;
    },
    revokeSession: async (sessionId) => {
        await prisma.$transaction([
            prisma.verification.deleteMany({
                where: { identifier: `${REFRESH_GRANT_PREFIX}${sessionId}` },
            }),
            prisma.session.deleteMany({ where: { id: sessionId } }),
        ]);
    },
});
