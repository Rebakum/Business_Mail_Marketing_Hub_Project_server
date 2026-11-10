// validations/auth.validation.ts (add alongside registerUserSchema)

import z from "zod";

export const loginUserSchema = z.object({
    email: z.string().trim().toLowerCase().email("Invalid email address"),
    password: z.string().min(1, "Password is required"),
});

export type ILoginUserPayload = z.infer<typeof loginUserSchema>;