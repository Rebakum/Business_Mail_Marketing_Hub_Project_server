import { z } from "zod";
import { envVars } from "@/app/config/env";

const providerSchema = z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);

const connectionConfigSchema = z.record(z.string(), z.unknown()).superRefine((config, context) => {
    if ("saveToSent" in config && typeof config.saveToSent !== "boolean") {
        context.addIssue({
            code: "custom",
            path: ["saveToSent"],
            message: "Save-to-Sent must be a boolean.",
        });
    }
});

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
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(2048).optional(),
    q: z.string()
        .trim()
        .min(1)
        .max(100)
        .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Search query contains control characters.")
        .optional(),
}).strict();

export const mailboxFolderSchema = z.string().trim().min(1).max(255);
export const mailboxUidSchema = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const mailboxAttachmentIndexSchema = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const mailboxUidValiditySchema = z.string().regex(/^\d{1,20}$/);
export const mailboxReadSchema = z.object({
    uidValidity: mailboxUidValiditySchema,
}).strict();
export const mailboxBulkReadSchema = z.object({
    uidValidity: mailboxUidValiditySchema,
    uids: z.array(mailboxUidSchema).min(1).max(50),
}).strict();

const recipientListSchema = z.array(
    z.string().trim().min(1).max(320).email().transform((email) => email.toLowerCase()),
).max(50);

export function isSafeMarketingUnsubscribeUrl(value: string, allowLocalDev = false): boolean {
    if (/[\u0000-\u0020\u007f]/.test(value)) return false;
    try {
        const url = new URL(value);
        const isLocalHttp = allowLocalDev &&
            url.protocol === "http:" &&
            (url.hostname === "localhost" || url.hostname === "127.0.0.1");
        return (url.protocol === "https:" || isLocalHttp) &&
            Boolean(url.hostname) &&
            !url.username &&
            !url.password;
    } catch {
        return false;
    }
}

const draftAttachmentSchema = z.object({
    filename: z.string().trim().min(1).max(255),
    contentType: z.string().trim().toLowerCase().min(1).max(128),
    contentBase64: z.string().min(1).max(7 * 1024 * 1024),
}).strict();

const emailHtmlSchema = z.string().max(1024 * 1024).refine(
    (html) => !/data:image\//i.test(html),
    "Inline images are not supported. Attach the image as a file instead.",
);

export const saveMailboxDraftSchema = z.object({
    to: recipientListSchema,
    cc: recipientListSchema,
    bcc: recipientListSchema,
    subject: z.string().max(998).refine(
        (subject) => !/[\r\n]/.test(subject),
        "Subject must not contain line breaks.",
    ),
    html: emailHtmlSchema,
    text: z.string().max(1024 * 1024),
    attachments: z.array(draftAttachmentSchema).max(5).optional(),
}).strict();

const outgoingAttachmentSchema = z.object({
    filename: z.string().trim().min(1).max(255),
    contentType: z.string().trim().toLowerCase().min(1).max(128),
    contentBase64: z.string().min(1).max(7 * 1024 * 1024),
}).strict();

export const sendEmailSchema = z.object({
    mode: z.enum(["new", "reply", "reply-all", "forward"]).default("new"),
    folder: mailboxFolderSchema.optional(),
    uid: mailboxUidSchema.optional(),
    to: recipientListSchema.optional(),
    cc: recipientListSchema.optional(),
    bcc: recipientListSchema.optional(),
    subject: z.string().trim().min(1).max(998).refine(
        (subject) => !/[\r\n]/.test(subject),
        "Subject must not contain line breaks.",
    ).optional(),
    text: z.string().max(1024 * 1024).optional(),
    html: emailHtmlSchema.optional(),
    marketingUnsubscribeUrl: z.string().max(2048).refine(
        (value) => isSafeMarketingUnsubscribeUrl(
            value,
            envVars.NODE_ENV === "development" && envVars.MAILHUB_ALLOW_LOCAL_DEV === true,
        ),
        "Unsubscribe URL must be a safe HTTPS URL or an explicitly enabled local development URL.",
    ).optional(),
    attachments: z.array(outgoingAttachmentSchema).max(5).optional(),
}).strict().superRefine((input, context) => {
    if ((input.mode === "new" || input.mode === "forward") && !input.to?.length) {
        context.addIssue({
            code: "custom",
            path: ["to"],
            message: "At least one recipient is required.",
        });
    }
    if (input.mode === "new" && !input.subject) {
        context.addIssue({
            code: "custom",
            path: ["subject"],
            message: "A subject is required for a new email.",
        });
    }
    if (!input.text && !input.html && input.mode === "new") {
        context.addIssue({
            code: "custom",
            path: ["text"],
            message: "Email text or HTML content is required.",
        });
    }
    if (input.mode !== "new" && (!input.folder || input.uid === undefined)) {
        context.addIssue({
            code: "custom",
            path: ["uid"],
            message: "A source folder and message UID are required for reply or forward.",
        });
    }
});

export const moveMailboxMessageSchema = z.object({
    destination: mailboxFolderSchema,
}).strict();

export type CreateMailboxInput = z.infer<typeof createMailboxSchema>;
export type UpdateMailboxInput = z.infer<typeof updateMailboxSchema>;
export type SendEmailInput = z.infer<typeof sendEmailSchema>;
export type SaveMailboxDraftInput = z.infer<typeof saveMailboxDraftSchema>;
