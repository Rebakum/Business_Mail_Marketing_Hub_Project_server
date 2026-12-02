import { z } from "zod";

const uuid = z.string().uuid();
export const marketingEmailSchema = z.string().trim().email().max(320).transform((value) => value.toLowerCase());
const email = marketingEmailSchema;

const contactFieldsSchema = z.object({
    email,
    name: z.string().trim().max(160).optional(),
    firstName: z.string().trim().max(160).optional(),
    lastName: z.string().trim().max(160).optional(),
    company: z.string().trim().max(160).optional(),
    jobTitle: z.string().trim().max(160).optional(),
    marketingConsent: z.boolean().default(false),
    consentSource: z.string().trim().min(1).max(120).optional(),
}).strict();

export const contactInputSchema = contactFieldsSchema.refine(
    (input) => !input.marketingConsent || Boolean(input.consentSource),
    { path: ["consentSource"], message: "A consent source is required when marketing consent is given." },
);

export const contactUpdateSchema = contactFieldsSchema.partial().strict().refine(
    (input) => Object.keys(input).length > 0,
    { message: "At least one contact field is required." },
).refine(
    (input) => !input.marketingConsent || Boolean(input.consentSource),
    { path: ["consentSource"], message: "A consent source is required when marketing consent is given." },
);

export const contactListQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    search: z.string().trim().max(200).optional(),
    status: z.enum(["ACTIVE", "UNSUBSCRIBED", "SUPPRESSED", "ARCHIVED"]).optional(),
    listId: uuid.optional(),
    verification: z.enum(["verified", "not_verified"]).optional(),
}).strict();

export const csvImportSchema = z.object({
    csv: z.string().min(1).max(2 * 1024 * 1024),
}).strict();

export const contactListInputSchema = z.object({
    name: z.string().trim().min(1).max(120),
}).strict();

export const contactListMembersSchema = z.object({
    contactIds: z.array(uuid).min(1).max(1000),
}).strict().refine(
    ({ contactIds }) => new Set(contactIds).size === contactIds.length,
    { path: ["contactIds"], message: "Contact IDs must be unique." },
);

const emailTemplateFieldsSchema = z.object({
    name: z.string().trim().min(1).max(120),
    subject: z.string().trim().min(1).max(998).refine((value) => !/[\r\n]/.test(value)),
    bodyHtml: z.string().min(1).max(1024 * 1024),
    bodyText: z.string().max(1024 * 1024).optional(),
}).strict();
export const emailTemplateInputSchema = emailTemplateFieldsSchema;
export const emailTemplateUpdateSchema = emailTemplateFieldsSchema.partial().strict().refine(
    (input) => Object.keys(input).length > 0,
    { message: "At least one template field is required." },
);

const campaignFieldsSchema = z.object({
    name: z.string().trim().min(1).max(160),
    subjectLine: z.string().trim().max(998).refine((value) => !/[\r\n]/.test(value)).optional(),
    templateId: uuid.optional(),
    mailboxId: uuid.nullable().optional(),
    listIds: z.array(uuid).max(100).default([]),
    bodyHtml: z.string().max(1024 * 1024).optional(),
    bodyText: z.string().max(1024 * 1024).optional(),
    scheduledAt: z.coerce.date().nullable().optional(),
}).strict();

export const campaignInputSchema = campaignFieldsSchema.refine(
    ({ listIds }) => new Set(listIds).size === listIds.length,
    { path: ["listIds"], message: "List IDs must be unique." },
);

export const campaignUpdateSchema = campaignFieldsSchema.partial().strict().refine(
    (input) => Object.keys(input).length > 0,
    { message: "At least one campaign field is required." },
).refine(
    ({ listIds }) => listIds === undefined || new Set(listIds).size === listIds.length,
    { path: ["listIds"], message: "List IDs must be unique." },
);

export const campaignQueueSchema = z.object({
    scheduledAt: z.coerce.date().optional(),
}).strict();

export const campaignCancelSchema = z.object({}).strict();

export const campaignTestEmailSchema = z.object({
    to: email,
}).strict();

export const campaignRecipientsQuerySchema = z.object({
    status: z.enum(["queued", "submitted", "failed", "bounced", "skipped"]).optional(),
    cursor: z.string().min(1).max(2048).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

export const retryFailedCampaignSchema = z.object({}).strict();

export const campaignListQuerySchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

const analyticsDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, "Date must be a valid YYYY-MM-DD value.");

const campaignAnalyticsRangeFields = z.object({
    from: analyticsDate,
    to: analyticsDate,
}).strict();

function validateCampaignAnalyticsRange(
    { from, to }: { from: string; to: string },
    context: z.RefinementCtx,
): void {
    const fromTime = Date.parse(`${from}T00:00:00.000Z`);
    const toTime = Date.parse(`${to}T00:00:00.000Z`);
    if (fromTime > toTime) {
        context.addIssue({ code: "custom", path: ["to"], message: "End date must be on or after start date." });
    } else if (toTime - fromTime > 365 * 24 * 60 * 60 * 1000) {
        context.addIssue({ code: "custom", path: ["to"], message: "Date range cannot exceed 366 days." });
    }
}

export const campaignAnalyticsQuerySchema = campaignAnalyticsRangeFields.extend({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    status: z.enum(["DRAFT", "SCHEDULED", "QUEUED", "RUNNING", "PAUSED", "CANCELED", "COMPLETED", "FAILED"]).optional(),
    sortBy: z.enum(["name", "status", "createdAt", "recipients", "accepted", "bounced", "failed"]).default("createdAt"),
    sortOrder: z.enum(["asc", "desc"]).default("desc"),
}).strict().superRefine(validateCampaignAnalyticsRange);

export const campaignPerformanceQuerySchema = campaignAnalyticsQuerySchema;

export const suppressionListQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(2048).optional(),
    search: z.string().trim().max(200).optional(),
    reason: z.enum(["UNSUBSCRIBE", "BOUNCE", "INVALID", "COMPLAINT", "MANUAL"]).optional(),
}).strict();

export const suppressionInputSchema = z.object({
    email,
    reason: z.enum(["UNSUBSCRIBE", "BOUNCE", "INVALID", "COMPLAINT", "MANUAL"]),
    source: z.string().trim().min(1).max(120).optional(),
}).strict();

export const suppressionRemovalSchema = z.object({
    reOptedIn: z.boolean().optional(),
    note: z.string().trim().max(500).optional(),
}).strict().refine(
    ({ reOptedIn, note }) => !reOptedIn || Boolean(note),
    { path: ["note"], message: "A note is required to record re-opt-in." },
);

export const publicUnsubscribeSchema = z.object({
    token: z.string().min(32).max(128).regex(/^[A-Za-z0-9_-]+$/),
}).strict();

export type ContactInput = z.infer<typeof contactInputSchema>;
export type ContactUpdateInput = z.infer<typeof contactUpdateSchema>;
export type ContactListInput = z.infer<typeof contactListInputSchema>;
export type EmailTemplateInput = z.infer<typeof emailTemplateInputSchema>;
export type CampaignInput = z.infer<typeof campaignInputSchema>;
export type CampaignUpdateInput = z.infer<typeof campaignUpdateSchema>;
export type CampaignAnalyticsInput = z.infer<typeof campaignAnalyticsQuerySchema>;
export type CampaignPerformanceInput = z.infer<typeof campaignPerformanceQuerySchema>;
