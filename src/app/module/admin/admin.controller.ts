import { Request, Response } from "express";
import status from "http-status";
import { z } from "zod";
import { catchAsync } from "@/app/shared/catchAsync";
import { sendResponse } from "@/app/utils/sendResponse";
import { AdminService } from "./admin.service";
import {
    createStaffSchema,
    listUsersQuerySchema,
    updateStaffProfileSchema,
    createPlanSchema,
    updatePlanSchema,
    workspaceSubscriptionSchema,
} from "./admin.validation";

export const AdminController = {

    // ── POST /admin/executive-admins ─────────────────────────────────────────
    createExecutiveAdmin: catchAsync(async (req: Request, res: Response) => {
        const requesterId = req.user!.userId;

        const parsed = createStaffSchema.parse(req.body);

        const result = await AdminService.createExecutiveAdmin(requesterId, parsed);

        sendResponse(res, {
            httpStatusCode: status.CREATED,
            success: true,
            message: "Executive Admin created successfully.",
            result,
        });
    }),

    // ── POST /admin/employees ────────────────────────────────────────────────
    createEmployee: catchAsync(async (req: Request, res: Response) => {
        const requesterId = req.user!.userId;

        const parsed = createStaffSchema.parse(req.body);

        const result = await AdminService.createEmployee(requesterId, parsed);

        sendResponse(res, {
            httpStatusCode: status.CREATED,
            success: true,
            message: "Employee created successfully.",
            result,
        });
    }),

    // ── GET /admin/users ─────────────────────────────────────────────────────
    getAllUsers: catchAsync(async (req: Request, res: Response) => {
        const requesterId = req.user!.userId;
        const query = listUsersQuerySchema.parse(req.query);

        const result = await AdminService.getAllUsers(requesterId, query.page, query.limit, query);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Users retrieved successfully.",
            result,
        });
    }),

    // ── GET /admin/employees ─────────────────────────────────────────────────
    getAllEmployees: catchAsync(async (req: Request, res: Response) => {
        const requesterId = req.user!.userId;
        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));

        const result = await AdminService.getAllEmployees(requesterId, page, limit);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Employees retrieved successfully.",
            result,
        });
    }),

    // ── GET /admin/me ────────────────────────────────────────────────────────
    getMyProfile: catchAsync(async (req: Request, res: Response) => {
        const userId = req.user!.userId;

        const result = await AdminService.getMyProfile(userId);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Profile retrieved successfully.",
            result,
        });
    }),

    // ── PATCH /admin/me ──────────────────────────────────────────────────────
    updateMyProfile: catchAsync(async (req: Request, res: Response) => {
        const userId = req.user!.userId;

        const parsed = updateStaffProfileSchema.parse(req.body);

        const result = await AdminService.updateMyProfile(userId, parsed);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Profile updated successfully.",
            result,
        });
    }),

    getBillingOverview: catchAsync(async (req: Request, res: Response) => {
        const result = await AdminService.getBillingOverview(req.user!.userId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Billing overview retrieved successfully.",
            result,
        });
    }),

    createPlan: catchAsync(async (req: Request, res: Response) => {
        const input = createPlanSchema.parse(req.body);
        const result = await AdminService.createPlan(req.user!.userId, input);
        sendResponse(res, {
            httpStatusCode: status.CREATED,
            success: true,
            message: "Plan created successfully.",
            result,
        });
    }),

    updatePlan: catchAsync(async (req: Request, res: Response) => {
        const planId = z.string().uuid().parse(req.params.planId);
        const input = updatePlanSchema.parse(req.body);
        const result = await AdminService.updatePlan(req.user!.userId, planId, input);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Plan updated successfully.",
            result,
        });
    }),

    deactivatePlan: catchAsync(async (req: Request, res: Response) => {
        const planId = z.string().uuid().parse(req.params.planId);
        const result = await AdminService.deactivatePlan(req.user!.userId, planId);
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Plan deactivated successfully.",
            result,
        });
    }),

    setWorkspaceSubscription: catchAsync(async (req: Request, res: Response) => {
        const organizationId = z.string().uuid().parse(req.params.organizationId);
        const input = workspaceSubscriptionSchema.parse(req.body);
        const result = await AdminService.setWorkspaceSubscription(
            req.user!.userId,
            organizationId,
            input,
        );
        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: "Workspace subscription updated successfully.",
            result,
        });
    }),

    // ── DELETE /admin/users/:userId ──────────────────────────────────────────
    deleteUser: catchAsync(async (req: Request, res: Response) => {
        const requesterId = req.user!.userId;
        const targetUserId = req.params.userId as string;

        const result = await AdminService.deleteUser(requesterId, targetUserId as string);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: result.message,
            result: null,
        });
    }),

    // ── PATCH /admin/users/:userId/suspend ───────────────────────────────────
    suspendUser: catchAsync(async (req: Request, res: Response) => {
        const requesterId = req.user!.userId;
        const targetUserId = req.params.userId as string;

        const result = await AdminService.suspendUser(requesterId, targetUserId as string);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: result.message,
            result: null,
        });
    }),

    // ── PATCH /admin/users/:userId/reinstate ─────────────────────────────────
    reinstateUser: catchAsync(async (req: Request, res: Response) => {
        const requesterId = req.user!.userId;
        const targetUserId = req.params.userId as string;

        const result = await AdminService.reinstateUser(requesterId, targetUserId as string);

        sendResponse(res, {
            httpStatusCode: status.OK,
            success: true,
            message: result.message,
            result: null,
        });
    }),
};
