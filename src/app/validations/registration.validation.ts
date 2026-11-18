import { z } from "zod";

export const registerUserSchema = z.object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(100),
    email: z.string().trim().toLowerCase().email("Invalid email address"),
    password: z.string()
        .min(8, "Password must be at least 8 characters")
        .regex(/[A-Z]/, "Must contain at least one uppercase letter")
        .regex(/[0-9]/, "Must contain at least one number"),
});

export const resendVerificationEmailSchema = z.object({
    email: z.string().trim().toLowerCase().email("Invalid email address"),
});

export type IRegisterUserPayload = z.infer<typeof registerUserSchema>;