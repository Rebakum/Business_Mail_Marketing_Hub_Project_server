import { prisma } from "@/app/lib/prisma";
import { auth } from "@/app/lib/auth";
import { AppError } from "@/app/errorHelpers/AppError";
import { generateTempPassword } from "@/app/utils/generateTempPassword";
import { AccountType, PlatformRole, UserStatus } from "../../../../prisma/generated/prisma/enums";
import { ICreateStaffPayload, IUpdateStaffProfilePayload } from "./admin.validation";
import status from "http-status";

// ─── Internal helper: rollback orphaned auth user on post-signup failure ─────
async function rollbackOrphanedUser(userId: string) {
    try {
        await prisma.user.delete({ where: { id: userId } });
    } catch (cleanupError) {
        const errorName = cleanupError instanceof Error ? cleanupError.name : "UnknownError";
        console.error(`[ADMIN_SERVICE][ROLLBACK_FAILED] Cleanup failed (${errorName}); manual database intervention may be required.`);
    }
}

// ─── Internal helper: get requester's full DB record and verify they exist ────
async function getVerifiedRequester(requesterId: string) {
    const requester = await prisma.user.findUnique({
        where: { id: requesterId },
        select: { id: true, platformRole: true, accountType: true, isDeleted: true, status: true },
    });

    if (
        !requester ||
        requester.isDeleted ||
        requester.status !== UserStatus.ACTIVE ||
        requester.accountType !== AccountType.STAFF ||
        !requester.platformRole
    ) {
        throw new AppError(status.UNAUTHORIZED, "Requester account not found.");
    }

    return requester;
}

export const AdminService = {

    // ─────────────────────────────────────────────────────────────────────────
    // CREATE EXECUTIVE ADMIN
    // Who can call: SUPER_ADMIN only
    // ─────────────────────────────────────────────────────────────────────────
    async createExecutiveAdmin(requesterId: string, payload: ICreateStaffPayload) {
        const requester = await getVerifiedRequester(requesterId);

        // Permission guard (belt-and-suspenders — middleware already checked, but service must be safe standalone)
        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins can create Executive Admins.");
        }

        const normalizedEmail = payload.email.toLowerCase().trim();

        // Pre-check: email must not already exist
        const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (existing) {
            throw new AppError(status.CONFLICT, "An account with this email already exists.");
        }

        // Generate a temp password — admin will share this with the new exec admin
        const tempPassword = generateTempPassword();
        // Step 1: Create via Better-Auth (handles password hashing consistently with login)
        let authData;
        try {
            authData = await auth.api.signUpEmail({
                body: { name: payload.name, email: normalizedEmail, password: tempPassword },
                headers: new Headers(),
            });
        } catch (error: any) {
            const errorName = error instanceof Error ? error.name : "UnknownError";
            console.error(`[ADMIN_SERVICE] Better Auth staff account creation failed (${errorName}).`);
            throw new AppError(
                error?.status ?? status.BAD_REQUEST,
                "Failed to create account."
            );
        }

        if (!authData?.user) {
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Account creation returned no user data.");
        }

        const newUserId = authData.user.id;

        // Step 2: Promote to EXECUTIVE_ADMIN + STAFF
        try {
            const promoted = await prisma.user.update({
                where: { id: newUserId },
                data: {
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.EXECUTIVE_ADMIN,
                    emailVerified: true, // admin-created accounts are pre-verified
                },
                select: {
                    id: true, name: true, email: true,
                    accountType: true, platformRole: true, status: true, createdAt: true,
                },
            });

            return {
                user: promoted,
                temporaryPassword: tempPassword, // caller must relay this securely; replace with email later
            };
        } catch (error) {
            const errorName = error instanceof Error ? error.name : "UnknownError";
            console.error(`[ADMIN_SERVICE] Executive Admin role assignment failed (${errorName}); rolling back account.`);
            await rollbackOrphanedUser(newUserId);
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Account creation could not be completed. Please try again.");
        }
    },

    // ─────────────────────────────────────────────────────────────────────────
    // CREATE EMPLOYEE
    // Who can call: SUPER_ADMIN or EXECUTIVE_ADMIN
    // ─────────────────────────────────────────────────────────────────────────
    async createEmployee(requesterId: string, payload: ICreateStaffPayload) {
        const requester = await getVerifiedRequester(requesterId);

        const canCreate =
            requester.platformRole === PlatformRole.SUPER_ADMIN ||
            requester.platformRole === PlatformRole.EXECUTIVE_ADMIN;

        if (!canCreate) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins and Executive Admins can create Employees.");
        }

        const normalizedEmail = payload.email.toLowerCase().trim();

        // Pre-check: email uniqueness
        const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (existing) {
            throw new AppError(status.CONFLICT, "An account with this email already exists.");
        }

        const tempPassword = generateTempPassword();
        // Step 1: Create via Better-Auth
        let authData;
        try {
            authData = await auth.api.signUpEmail({
                body: { name: payload.name, email: normalizedEmail, password: tempPassword },
                headers: new Headers(),
            });
        } catch (error: any) {
            const errorName = error instanceof Error ? error.name : "UnknownError";
            console.error(`[ADMIN_SERVICE] Better Auth staff account creation failed (${errorName}).`);
            throw new AppError(
                error?.status ?? status.BAD_REQUEST,
                "Failed to create account."
            );
        }

        if (!authData?.user) {
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Account creation returned no user data.");
        }

        const newUserId = authData.user.id;

        // Step 2: Promote to EMPLOYEE + STAFF
        try {
            const promoted = await prisma.user.update({
                where: { id: newUserId },
                data: {
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.EMPLOYEE,
                    emailVerified: true,
                },
                select: {
                    id: true, name: true, email: true,
                    accountType: true, platformRole: true, status: true, createdAt: true,
                },
            });

            return {
                user: promoted,
                temporaryPassword: tempPassword,
            };
        } catch (error) {
            const errorName = error instanceof Error ? error.name : "UnknownError";
            console.error(`[ADMIN_SERVICE] Employee role assignment failed (${errorName}); rolling back account.`);
            await rollbackOrphanedUser(newUserId);
            throw new AppError(status.INTERNAL_SERVER_ERROR, "Account creation could not be completed. Please try again.");
        }
    },

    // ─────────────────────────────────────────────────────────────────────────
    // GET ALL USERS (paginated)
    // Who can call: SUPER_ADMIN only
    // ─────────────────────────────────────────────────────────────────────────
    async getAllUsers(requesterId: string, page = 1, limit = 20) {
        const requester = await getVerifiedRequester(requesterId);
        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins can view all users.");
        }

        const skip = (page - 1) * limit;

        const [users, total] = await Promise.all([
            prisma.user.findMany({
                where: { isDeleted: false },
                select: {
                    id: true, name: true, email: true,
                    accountType: true, platformRole: true,
                    status: true, emailVerified: true,
                    lastLogin: true, createdAt: true,
                    memberships: {
                        select: {
                            organization: {
                                select: {
                                    name: true,
                                    subscription: {
                                        select: {
                                            plan: {
                                                select: {
                                                    name: true,
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                },
                orderBy: { createdAt: "desc" },
                skip,
                take: limit,
            }),
            prisma.user.count({ where: { isDeleted: false } }),
        ]);

        return {
            users,
            meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
    },

    // ─────────────────────────────────────────────────────────────────────────
    // GET ALL EMPLOYEES (paginated)
    // Who can call: SUPER_ADMIN (all employees) or EXECUTIVE_ADMIN (all employees)
    // Neither can see Super Admins or other Executive Admins via this endpoint
    // ─────────────────────────────────────────────────────────────────────────
    async getAllEmployees(requesterId: string, page = 1, limit = 20) {
        const requester = await getVerifiedRequester(requesterId);

        const canAccess =
            requester.platformRole === PlatformRole.SUPER_ADMIN ||
            requester.platformRole === PlatformRole.EXECUTIVE_ADMIN;

        if (!canAccess) {
            throw new AppError(status.FORBIDDEN, "Access denied.");
        }

        const skip = (page - 1) * limit;

        const [employees, total] = await Promise.all([
            prisma.user.findMany({
                where: {
                    isDeleted: false,
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.EMPLOYEE,
                },
                select: {
                    id: true, name: true, email: true,
                    accountType: true, platformRole: true,
                    status: true, emailVerified: true,
                    lastLogin: true, createdAt: true,
                },
                orderBy: { createdAt: "desc" },
                skip,
                take: limit,
            }),
            prisma.user.count({
                where: {
                    isDeleted: false,
                    accountType: AccountType.STAFF,
                    platformRole: PlatformRole.EMPLOYEE,
                },
            }),
        ]);

        return {
            employees,
            meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
    },

    // ─────────────────────────────────────────────────────────────────────────
    // GET OWN PROFILE
    // Who can call: any STAFF user
    // ─────────────────────────────────────────────────────────────────────────
    async getMyProfile(userId: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true, name: true, email: true,
                accountType: true, platformRole: true,
                status: true, emailVerified: true,
                timezone: true, country: true,
                lastLogin: true, createdAt: true, updatedAt: true,
            },
        });

        if (!user) {
            throw new AppError(status.NOT_FOUND, "User not found.");
        }

        return user;
    },

    // ─────────────────────────────────────────────────────────────────────────
    // UPDATE OWN PROFILE
    // Who can call: any STAFF user (cannot change role or email)
    // ─────────────────────────────────────────────────────────────────────────
    async updateMyProfile(userId: string, payload: IUpdateStaffProfilePayload) {
        const existing = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, isDeleted: true } });
        if (!existing || existing.isDeleted) {
            throw new AppError(status.NOT_FOUND, "User not found.");
        }

        // Build update data from only the provided fields
        const updateData: Record<string, string> = {};
        if (payload.name !== undefined) updateData.name = payload.name;
        if (payload.timezone !== undefined) updateData.timezone = payload.timezone;
        if (payload.country !== undefined) updateData.country = payload.country;

        const updated = await prisma.user.update({
            where: { id: userId },
            data: updateData,
            select: {
                id: true, name: true, email: true,
                accountType: true, platformRole: true,
                timezone: true, country: true,
                updatedAt: true,
            },
        });

        return updated;
    },

    // ─────────────────────────────────────────────────────────────────────────
    // SOFT DELETE USER
    // Who can call: SUPER_ADMIN only
    // Cannot delete: themselves
    // ─────────────────────────────────────────────────────────────────────────
    async deleteUser(requesterId: string, targetUserId: string) {
        const requester = await getVerifiedRequester(requesterId);
        if (requester.platformRole !== PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Only Super Admins can delete users.");
        }

        if (requesterId === targetUserId) {
            throw new AppError(status.BAD_REQUEST, "You cannot delete your own account.");
        }

        const target = await prisma.user.findUnique({
            where: { id: targetUserId },
            select: { id: true, email: true, platformRole: true, isDeleted: true },
        });

        if (!target || target.isDeleted) {
            throw new AppError(status.NOT_FOUND, "User not found.");
        }

        // Prevent deleting another SUPER_ADMIN
        if (target.platformRole === PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Super Admin accounts cannot be deleted.");
        }

        await prisma.user.update({
            where: { id: targetUserId },
            data: { isDeleted: true, status: UserStatus.DEACTIVATED },
        });

        return { message: `User ${target.email} has been successfully deleted.` };
    },

    // ─────────────────────────────────────────────────────────────────────────
    // SUSPEND USER
    // Who can call: SUPER_ADMIN (any non-super-admin), EXECUTIVE_ADMIN (employees only)
    // ─────────────────────────────────────────────────────────────────────────
    async suspendUser(requesterId: string, targetUserId: string) {
        const requester = await getVerifiedRequester(requesterId);

        const canSuspend =
            requester.platformRole === PlatformRole.SUPER_ADMIN ||
            requester.platformRole === PlatformRole.EXECUTIVE_ADMIN;

        if (!canSuspend) {
            throw new AppError(status.FORBIDDEN, "You do not have permission to suspend users.");
        }

        if (requesterId === targetUserId) {
            throw new AppError(status.BAD_REQUEST, "You cannot suspend your own account.");
        }

        const target = await prisma.user.findUnique({
            where: { id: targetUserId },
            select: { id: true, email: true, platformRole: true, status: true, isDeleted: true },
        });

        if (!target || target.isDeleted) {
            throw new AppError(status.NOT_FOUND, "User not found.");
        }

        // EXECUTIVE_ADMIN can only suspend EMPLOYEES
        if (
            requester.platformRole === PlatformRole.EXECUTIVE_ADMIN &&
            target.platformRole !== PlatformRole.EMPLOYEE
        ) {
            throw new AppError(status.FORBIDDEN, "Executive Admins can only suspend Employees.");
        }

        // Prevent suspending another SUPER_ADMIN
        if (target.platformRole === PlatformRole.SUPER_ADMIN) {
            throw new AppError(status.FORBIDDEN, "Super Admin accounts cannot be suspended.");
        }

        if (target.status === UserStatus.SUSPENDED) {
            throw new AppError(status.CONFLICT, "This user is already suspended.");
        }

        await prisma.user.update({
            where: { id: targetUserId },
            data: { status: UserStatus.SUSPENDED },
        });

        return { message: `User ${target.email} has been suspended.` };
    },

    // ─────────────────────────────────────────────────────────────────────────
    // REINSTATE (UN-SUSPEND) USER
    // Who can call: SUPER_ADMIN (any), EXECUTIVE_ADMIN (employees only)
    // ─────────────────────────────────────────────────────────────────────────
    async reinstateUser(requesterId: string, targetUserId: string) {
        const requester = await getVerifiedRequester(requesterId);

        const canReinstate =
            requester.platformRole === PlatformRole.SUPER_ADMIN ||
            requester.platformRole === PlatformRole.EXECUTIVE_ADMIN;

        if (!canReinstate) {
            throw new AppError(status.FORBIDDEN, "You do not have permission to reinstate users.");
        }

        const target = await prisma.user.findUnique({
            where: { id: targetUserId },
            select: { id: true, email: true, platformRole: true, status: true, isDeleted: true },
        });

        if (!target || target.isDeleted) {
            throw new AppError(status.NOT_FOUND, "User not found.");
        }

        // EXECUTIVE_ADMIN can only reinstate EMPLOYEES
        if (
            requester.platformRole === PlatformRole.EXECUTIVE_ADMIN &&
            target.platformRole !== PlatformRole.EMPLOYEE
        ) {
            throw new AppError(status.FORBIDDEN, "Executive Admins can only reinstate Employees.");
        }

        if (target.status !== UserStatus.SUSPENDED) {
            throw new AppError(status.CONFLICT, "This user is not currently suspended.");
        }

        await prisma.user.update({
            where: { id: targetUserId },
            data: { status: UserStatus.ACTIVE },
        });

        return { message: `User ${target.email} has been reinstated.` };
    },
};
