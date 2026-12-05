import { Router } from "express";
import { AdminController } from "./admin.controller";
import { authenticate } from "@/app/middleware/authenticates";
import {
    requireSuperAdmin,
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
    requireSuperAdmin,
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
    requireSuperAdmin,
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

router.get(
    "/billing",
    authenticate,
    requireSuperAdmin,
    AdminController.getBillingOverview
);

router.post(
    "/billing/plans",
    authenticate,
    requireSuperAdmin,
    AdminController.createPlan
);

router.patch(
    "/billing/plans/:planId",
    authenticate,
    requireSuperAdmin,
    AdminController.updatePlan
);

router.patch(
    "/billing/plans/:planId/deactivate",
    authenticate,
    requireSuperAdmin,
    AdminController.deactivatePlan
);

router.put(
    "/billing/subscriptions/:organizationId",
    authenticate,
    requireSuperAdmin,
    AdminController.setWorkspaceSubscription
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

// PATCH /api/v1/admin/users/:userId/suspend  →  SUPER_ADMIN only
router.patch(
    "/users/:userId/suspend",
    authenticate,
    requireSuperAdmin,
    AdminController.suspendUser
);

// PATCH /api/v1/admin/users/:userId/reinstate  →  SUPER_ADMIN only
router.patch(
    "/users/:userId/reinstate",
    authenticate,
    requireSuperAdmin,
    AdminController.reinstateUser
);

export const AdminRouter = router;
