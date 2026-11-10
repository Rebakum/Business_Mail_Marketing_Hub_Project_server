import { NextFunction, Request, Response } from "express";
import { OrgRole } from "../../../prisma/generated/prisma/enums";
import { AppError } from "../errorHelpers/AppError";
import status from "http-status";
import { prisma } from "../lib/prisma";

interface MembershipAccess {
    role: OrgRole;
    removedAt: Date | null;
}

type FindMembership = (userId: string, organizationId: string) => Promise<MembershipAccess | null>;

export const createRequireOrgRole = (findMembership: FindMembership) =>
    (...allowedRoles: OrgRole[]) =>
        async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
        try {
            const userId = req.user?.userId;
            const organizationId = req.params.orgId;

            if (!userId) {
                throw new AppError(status.UNAUTHORIZED, "Unauthorized access! Please log in.");
            }

            if (typeof organizationId !== "string" || organizationId.length === 0) {
                throw new AppError(status.BAD_REQUEST, "Organization ID is required in the route");
            }

            const membership = await findMembership(userId, organizationId);

            if (!membership || membership.removedAt) {
                throw new AppError(status.FORBIDDEN, "You are not a member of this organization");
            }

            if (allowedRoles.length > 0 && !allowedRoles.includes(membership.role)) {
                throw new AppError(status.FORBIDDEN, "You do not have permission to perform this action");
            }

            req.orgRole = membership.role;
            next();
        } catch (error) {
            next(error);
        }
    };

export const requireOrgRole = createRequireOrgRole((userId, organizationId) =>
    prisma.membership.findUnique({
        where: {
            userId_organizationId: { userId, organizationId },
        },
        select: { role: true, removedAt: true },
    }),
);