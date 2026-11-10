import { NextFunction, Request, Response } from "express";
import { AccountType, PlatformRole } from "../../../prisma/generated/prisma/enums";
import { AppError } from "../errorHelpers/AppError";
import status from "http-status";

/**
 * requirePlatformRole — RBAC middleware factory for admin/staff routes.
 *
 * Usage (factory — flexible, any combination):
 *   router.get("/admin/users", authenticate, requirePlatformRole(PlatformRole.SUPER_ADMIN), handler)
 *
 * Usage (named convenience middleware — preferred for readability):
 *   router.get("/admin/users",      authenticate, requireSuperAdmin,    handler)
 *   router.post("/admin/employees", authenticate, requireSuperOrExec,   handler)
 *   router.get("/admin/me",         authenticate, requireAnyStaff,      handler)
 *
 * Checks (in order):
 *  1. req.user is populated  (authenticate must run first)
 *  2. accountType === STAFF  (customers are categorically excluded from admin routes)
 *  3. platformRole is in the allowed roles array
 */
export const requirePlatformRole = (...allowedRoles: PlatformRole[]) =>
    (req: Request, _res: Response, next: NextFunction): void => {
        try {
            const user = req.user;

            // ── Guard 1: Must be authenticated ──────────────────────────────────
            if (!user || !user.userId) {
                throw new AppError(status.UNAUTHORIZED, "Unauthorized access! Please log in.");
            }

            // ── Guard 2: Must be a STAFF account ────────────────────────────────
            // Customers (CUSTOMER accountType) are categorically excluded from all admin routes,
            // even if they somehow had a platformRole set in the DB.
            if (user.accountType !== AccountType.STAFF) {
                throw new AppError(status.FORBIDDEN, "You do not have permission to access this resource.");
            }

            // ── Guard 3: platformRole must exist and be in the allowed list ──────
            if (!user.platformRole) {
                throw new AppError(status.FORBIDDEN, "You do not have permission to access this resource.");
            }

            if (allowedRoles.length > 0 && !allowedRoles.includes(user.platformRole)) {
                throw new AppError(status.FORBIDDEN, "You do not have permission to perform this action.");
            }

            next();
        } catch (error) {
            next(error);
        }
    };

// ─────────────────────────────────────────────────────────────────────────────
// Named convenience middleware
// Pre-bound calls to requirePlatformRole() with the correct role(s) baked in.
// Import and drop these directly into any route — no args needed.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * requireSuperAdmin
 * Allows: SUPER_ADMIN only.
 * Use for: full user management, creating Executive Admins, viewing all users.
 *
 * Example:
 *   router.get("/admin/users", authenticate, requireSuperAdmin, handler)
 */
export const requireSuperAdmin = requirePlatformRole(PlatformRole.SUPER_ADMIN);

/**
 * requireExecutiveAdmin
 * Allows: EXECUTIVE_ADMIN only.
 * Use for: routes exclusive to Executive Admins.
 *
 * Example:
 *   router.get("/admin/exec-only", authenticate, requireExecutiveAdmin, handler)
 */
export const requireExecutiveAdmin = requirePlatformRole(PlatformRole.EXECUTIVE_ADMIN);

/**
 * requireEmployee
 * Allows: EMPLOYEE only.
 * Use for: routes exclusive to Employees.
 *
 * Example:
 *   router.get("/admin/my-tasks", authenticate, requireEmployee, handler)
 */
export const requireEmployee = requirePlatformRole(PlatformRole.EMPLOYEE);

/**
 * requireSuperOrExec
 * Allows: SUPER_ADMIN or EXECUTIVE_ADMIN.
 * Use for: creating employees, viewing employee list, suspending/reinstating users.
 *
 * Example:
 *   router.post("/admin/employees", authenticate, requireSuperOrExec, handler)
 */
export const requireSuperOrExec = requirePlatformRole(
    PlatformRole.SUPER_ADMIN,
    PlatformRole.EXECUTIVE_ADMIN,
);

/**
 * requireAnyStaff
 * Allows: SUPER_ADMIN, EXECUTIVE_ADMIN, or EMPLOYEE.
 * Use for: own-profile routes accessible to all internal staff.
 *
 * Example:
 *   router.get("/admin/me", authenticate, requireAnyStaff, handler)
 */
export const requireAnyStaff = requirePlatformRole(
    PlatformRole.SUPER_ADMIN,
    PlatformRole.EXECUTIVE_ADMIN,
    PlatformRole.EMPLOYEE,
);
