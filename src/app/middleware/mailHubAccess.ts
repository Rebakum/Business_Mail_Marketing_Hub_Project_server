import { NextFunction, Request, Response } from "express";
import status from "http-status";
import { AccountType, PlatformRole } from "../../../prisma/generated/prisma/enums";
import { AppError } from "../errorHelpers/AppError";
import { prisma } from "../lib/prisma";

type MembershipLookup = (userId: string, organizationId: string) => Promise<boolean>;

function isSuperAdmin(req: Request): boolean {
    return req.user?.accountType === AccountType.STAFF &&
        req.user.platformRole === PlatformRole.SUPER_ADMIN;
}

export function createRequireMailHubAccess() {
    return (req: Request, _res: Response, next: NextFunction): void => {
        const user = req.user;
        if (isSuperAdmin(req)) {
            next();
            return;
        }
        if (
            !user ||
            user.accountType !== AccountType.CUSTOMER ||
            user.platformRole !== null ||
            !user.emailVerified
        ) {
            next(new AppError(status.FORBIDDEN, "Verified active Mail Hub user access is required."));
            return;
        }
        next();
    };
}

export function createRequireMailHubOrganization(findMembership: MembershipLookup) {
    return async (req: Request, _res: Response, next: NextFunction, organizationId: string): Promise<void> => {
        if (!req.user || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(organizationId)) {
            next(new AppError(status.BAD_REQUEST, "Organization ID is invalid."));
            return;
        }
        try {
            if (!(await findMembership(req.user.userId, organizationId))) {
                next(new AppError(
                    isSuperAdmin(req) ? status.FORBIDDEN : status.NOT_FOUND,
                    isSuperAdmin(req) ? "This workspace is not available to this account." : "Organization not found.",
                ));
                return;
            }
            next();
        } catch (error) {
            next(error);
        }
    };
}

export function denySuperAdminPersonalMailHubData(req: Request, _res: Response, next: NextFunction): void {
    if (isSuperAdmin(req)) {
        next(new AppError(status.FORBIDDEN, "Personal Mail Hub data is not available to platform administrators."));
        return;
    }
    next();
}

export const requireMailHubAccess = createRequireMailHubAccess();
export const requireMailHubOrganization = createRequireMailHubOrganization(async (userId, organizationId) => {
    const membership = await prisma.membership.findFirst({
        where: {
            userId,
            organizationId,
            removedAt: null,
            role: "OWNER",
            organization: { isDeleted: false },
        },
        select: { id: true },
    });
    return membership !== null;
});
