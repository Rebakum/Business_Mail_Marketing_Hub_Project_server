import { z } from "zod";

const providerSchema = z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);

const connectionConfigSchema = z.record(z.string(), z.unknown());

export const createMailboxSchema = z.object({
    email: z.string().trim().email().max(320).transform((email) => email.toLowerCase()),
    provider: providerSchema,
    connectionConfig: connectionConfigSchema,
    credential: z.string().min(1).max(4096),
}).strict();

export const updateMailboxSchema = z.object({
    email: z.string().trim().email().max(320).transform((email) => email.toLowerCase()).optional(),
    provider: providerSchema.optional(),
    connectionConfig: connectionConfigSchema.optional(),
    credential: z.string().min(1).max(4096).optional(),
}).strict().refine(
    (input) => Object.values(input).some((value) => value !== undefined),
    { message: "At least one mailbox setting must be provided." },
);

export const mailboxMessagesQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(50).default(25),
    cursor: z.string().min(1).max(2048).optional(),
}).strict();

export const mailboxFolderSchema = z.string().trim().min(1).max(255);
export const mailboxUidSchema = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export type CreateMailboxInput = z.infer<typeof createMailboxSchema>;
export type UpdateMailboxInput = z.infer<typeof updateMailboxSchema>;
