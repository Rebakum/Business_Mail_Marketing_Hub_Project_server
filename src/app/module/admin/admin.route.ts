import { Router } from "express";
import { AdminController } from "./admin.controller";
import { authenticate } from "@/app/middleware/authenticates";
import {
    requireSuperAdmin,
    requireSuperOrExec,
    requireAnyStaff,
} from "@/app/middleware/requirePlatformRole";

const router = Router();

// ── All admin routes require a valid JWT (authenticate) ───────────────────────
// Then a named RBAC middleware narrows access by role.

// ────────────────────────────────────────────────────────────────────────────
// Staff creation
// ────────────────────────────────────────────────────────────────────────────

// POST /api/v1/admin/executive-admins  →  SUPER_ADMIN only
router.post(
    "/executive-admins",
    authenticate,
    requireSuperAdmin,
    AdminController.createExecutiveAdmin
);

// POST /api/v1/admin/employees  →  SUPER_ADMIN or EXECUTIVE_ADMIN
router.post(
    "/employees",
    authenticate,
    requireSuperOrExec,
    AdminController.createEmployee
);

// ────────────────────────────────────────────────────────────────────────────
// User listing
// ────────────────────────────────────────────────────────────────────────────

// GET /api/v1/admin/users?page=&limit=  →  SUPER_ADMIN only
router.get(
    "/users",
    authenticate,
    requireSuperAdmin,
    AdminController.getAllUsers
);

// GET /api/v1/admin/employees?page=&limit=  →  SUPER_ADMIN or EXECUTIVE_ADMIN
router.get(
    "/employees",
    authenticate,
    requireSuperOrExec,
    AdminController.getAllEmployees
);

// ────────────────────────────────────────────────────────────────────────────
// Own profile (any STAFF role)
// ────────────────────────────────────────────────────────────────────────────

// GET  /api/v1/admin/me  →  any STAFF user
router.get(
    "/me",
    authenticate,
    requireAnyStaff,
    AdminController.getMyProfile
);

// PATCH /api/v1/admin/me  →  any STAFF user
router.patch(
    "/me",
    authenticate,
    requireAnyStaff,
    AdminController.updateMyProfile
);

// ────────────────────────────────────────────────────────────────────────────
// User management actions
// ────────────────────────────────────────────────────────────────────────────

// DELETE /api/v1/admin/users/:userId  →  SUPER_ADMIN only (soft delete)
router.delete(
    "/users/:userId",
    authenticate,
    requireSuperAdmin,
    AdminController.deleteUser
);

// PATCH /api/v1/admin/users/:userId/suspend  →  SUPER_ADMIN or EXECUTIVE_ADMIN
// (service enforces: Exec Admin can only suspend Employees)
router.patch(
    "/users/:userId/suspend",
    authenticate,
    requireSuperOrExec,
    AdminController.suspendUser
);

// PATCH /api/v1/admin/users/:userId/reinstate  →  SUPER_ADMIN or EXECUTIVE_ADMIN
// (service enforces: Exec Admin can only reinstate Employees)
router.patch(
    "/users/:userId/reinstate",
    authenticate,
    requireSuperOrExec,
    AdminController.reinstateUser
);

export const AdminRouter = router;
