import { z } from "zod";

const uuid = z.string().uuid();

export const mailHubSettingsInputSchema = z.object({
    dailySendLimit: z.number().int().min(1).max(1_000_000).nullable(),
    ratePerMinute: z.number().int().min(1).max(600).nullable(),
    defaultMailboxId: uuid.nullable(),
}).strict();

export type MailHubSettingsInput = z.infer<typeof mailHubSettingsInputSchema>;
