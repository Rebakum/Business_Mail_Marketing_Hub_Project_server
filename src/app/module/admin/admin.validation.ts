import { z } from "zod";

// ── Create Staff (Executive Admin or Employee) ───────────────────────────────
// Called by SUPER_ADMIN for Executive Admin and Employee accounts.
// Password is generated server-side; only name + email are required from the caller.
export const createStaffSchema = z.object({
    name: z
        .string()
        .trim()
        .min(2, "Name must be at least 2 characters")
        .max(100, "Name must not exceed 100 characters"),
    email: z
        .string()
        .trim()
        .toLowerCase()
        .email("Invalid email address"),
});

export type ICreateStaffPayload = z.infer<typeof createStaffSchema>;

export const listUsersQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    search: z.string().trim().max(200).optional(),
    accountType: z.enum(["STAFF", "CUSTOMER"]).optional(),
    role: z.enum(["CUSTOMER", "SUPER_ADMIN", "EXECUTIVE_ADMIN", "EMPLOYEE"]).optional(),
    status: z.enum(["ACTIVE", "SUSPENDED", "DEACTIVATED", "PENDING_ACTIVATION"]).optional(),
    sortBy: z.enum(["sent30", "campaignCount", "contactCount", "createdAt", "lastLogin", "name"]).default("sent30"),
    sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict();

export type IListUsersQuery = z.infer<typeof listUsersQuerySchema>;

export function getUserManagementBlockReason(input: {
    requesterId: string;
    targetUserId: string;
    targetPlatformRole: string | null;
    targetStatus: string;
    operation: "suspend" | "delete";
    activeSuperAdminCount: number;
    totalSuperAdminCount: number;
}): "self" | "last-super-admin" | null {
    if (input.requesterId === input.targetUserId) return "self";
    if (
        input.targetPlatformRole === "SUPER_ADMIN" &&
        ((input.operation === "suspend" &&
            input.targetStatus === "ACTIVE" &&
            input.activeSuperAdminCount <= 1) ||
            (input.operation === "delete" && input.totalSuperAdminCount <= 1))
    ) {
        return "last-super-admin";
    }
    return null;
}

// ── Update Own Profile ───────────────────────────────────────────────────────
// Any STAFF user can update their own name, timezone, and country.
// All fields are optional — PATCH semantics.
export const updateStaffProfileSchema = z.object({
    name: z
        .string()
        .trim()
        .min(2, "Name must be at least 2 characters")
        .max(100, "Name must not exceed 100 characters")
        .optional(),
    timezone: z
        .string()
        .trim()
        .max(100)
        .optional(),
    country: z
        .string()
        .trim()
        .max(100)
        .optional(),
}).refine(
    (data) => Object.values(data).some((v) => v !== undefined),
    { message: "At least one field must be provided to update" }
);

export type IUpdateStaffProfilePayload = z.infer<typeof updateStaffProfileSchema>;

const planFieldsSchema = z.object({
    name: z.string().trim().min(2).max(80),
    code: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).transform((value) => value.toUpperCase()),
    priceBdt: z.number().finite().min(0).max(21_474_836.47).refine(
        (value) => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001,
        "Price must have at most 2 decimal places",
    ),
    interval: z.enum(["MONTHLY", "YEARLY"]),
    seatLimit: z.number().int().min(1).max(2_147_483_647).nullable(),
    campaignLimit: z.number().int().min(1).max(2_147_483_647).nullable(),
    contactLimit: z.number().int().min(1).max(2_147_483_647).nullable(),
}).strict();

export const createPlanSchema = planFieldsSchema.transform(({ priceBdt, ...fields }) => ({
    ...fields,
    priceCents: Math.round(priceBdt * 100),
    currency: "BDT" as const,
    isActive: true,
}));

export const updatePlanSchema = planFieldsSchema.partial()
    .refine((fields) => Object.keys(fields).length > 0, "At least one plan field must be provided")
    .transform(({ priceBdt, ...fields }) => ({
        ...fields,
        ...(priceBdt === undefined ? {} : { priceCents: Math.round(priceBdt * 100) }),
        ...(priceBdt === undefined ? {} : { currency: "BDT" as const }),
    }));

export const workspaceSubscriptionSchema = z.object({
    planId: z.string().uuid(),
    status: z.enum(["TRIALING", "ACTIVE", "PAST_DUE", "CANCELLED", "EXPIRED"]),
    trialEndsAt: z.string().datetime({ offset: true }).nullable(),
    currentPeriodEnd: z.string().datetime({ offset: true }).nullable(),
}).strict();

export type ICreatePlanPayload = z.infer<typeof createPlanSchema>;
export type IUpdatePlanPayload = z.infer<typeof updatePlanSchema>;
export type IWorkspaceSubscriptionPayload = z.infer<typeof workspaceSubscriptionSchema>;
