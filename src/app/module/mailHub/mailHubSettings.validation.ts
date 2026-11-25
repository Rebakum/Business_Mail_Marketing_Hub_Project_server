import { z } from "zod";

const uuid = z.string().uuid();

export const verificationModeSchema = z.enum(["OFF", "WARN", "ENFORCE"]);
export type VerificationMode = z.infer<typeof verificationModeSchema>;

export const mailHubSettingsInputSchema = z.object({
    dailySendLimit: z.number().int().min(1).max(1_000_000).nullable(),
    ratePerMinute: z.number().int().min(1).max(600).nullable(),
    defaultMailboxId: uuid.nullable(),
    verificationMode: verificationModeSchema.optional(),
}).strict();

export type MailHubSettingsInput = z.infer<typeof mailHubSettingsInputSchema>;
