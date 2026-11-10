import { z } from "zod";

// ── Create Staff (Executive Admin or Employee) ───────────────────────────────
// Called by SUPER_ADMIN (for exec admins) or SUPER_ADMIN/EXEC_ADMIN (for employees).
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
