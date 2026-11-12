import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { parse as parseCsv } from "csv-parse/sync";
import sanitizeHtml from "sanitize-html";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";
import type {
    CampaignInput,
    CampaignUpdateInput,
    ContactInput,
    ContactUpdateInput,
    EmailTemplateInput,
} from "./mailMarketing.validation";

const CONTACT_FIELDS = {
    id: true,
    organizationId: true,
    email: true,
    name: true,
    company: true,
    jobTitle: true,
    source: true,
    status: true,
    marketingConsentAt: true,
    consentSource: true,
    createdAt: true,
} as const;

function appError(code: number, message: string): AppError {
    return new AppError(code, message);
}

function isPrismaCode(error: unknown, code: string): boolean {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

async function databaseOperation<T>(operation: () => Promise<T>, conflictMessage?: string): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        if (error instanceof AppError) throw error;
        if (isPrismaCode(error, "P2002") && conflictMessage) {
            throw appError(status.CONFLICT, conflictMessage);
        }
        throw appError(status.INTERNAL_SERVER_ERROR, "Marketing data operation failed.");
    }
}

async function requireOrganization(organizationId: string): Promise<void> {
    const organization = await databaseOperation(() =>
        prisma.organization.findFirst({
            where: { id: organizationId, isDeleted: false },
            select: { id: true },
        }),
    );
    if (!organization) throw appError(status.NOT_FOUND, "Organization not found.");
}

function consentFields(input: { marketingConsent?: boolean; consentSource?: string }, previousAt?: Date | null) {
    if (input.marketingConsent === true) {
        return {
            marketingConsentAt: previousAt ?? new Date(),
            consentSource: input.consentSource,
        };
    }
    if (input.marketingConsent === false) {
        return { marketingConsentAt: null, consentSource: null };
    }
    return input.consentSource === undefined ? {} : { consentSource: input.consentSource };
}

export async function listContacts(
    organizationId: string,
    query: { page: number; limit: number; search?: string; status?: "ACTIVE" | "UNSUBSCRIBED" | "SUPPRESSED" | "ARCHIVED" },
) {
    await requireOrganization(organizationId);
    const search = query.search?.trim();
    const where = {
        organizationId,
        ...(query.status ? { status: query.status } : {}),
        ...(search
            ? {
                OR: [
                    { email: { contains: search, mode: "insensitive" as const } },
                    { name: { contains: search, mode: "insensitive" as const } },
                    { company: { contains: search, mode: "insensitive" as const } },
                ],
            }
            : {}),
    };
    const [items, total] = await databaseOperation(() => prisma.$transaction([
        prisma.contact.findMany({
            where,
            select: CONTACT_FIELDS,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: (query.page - 1) * query.limit,
            take: query.limit,
        }),
        prisma.contact.count({ where }),
    ]));
    return { items, page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) };
}

export async function createContact(organizationId: string, input: ContactInput) {
    await requireOrganization(organizationId);
    const normalizedEmail = input.email.toLowerCase();
    const suppression = await databaseOperation(() => prisma.suppression.findUnique({
        where: { organizationId_email: { organizationId, email: normalizedEmail } },
        select: { id: true },
    }));
    return databaseOperation(() => prisma.contact.create({
        data: {
            organizationId,
            email: normalizedEmail,
            name: input.name,
            company: input.company,
            jobTitle: input.jobTitle,
            source: "manual",
            status: suppression ? "SUPPRESSED" : "ACTIVE",
            ...consentFields(input),
        },
        select: CONTACT_FIELDS,
    }), "A contact with this email already exists in the organization.");
}

export async function updateContact(
    organizationId: string,
    contactId: string,
    input: ContactUpdateInput,
) {
    const existing = await databaseOperation(() => prisma.contact.findFirst({
        where: { id: contactId, organizationId },
        select: { id: true, email: true, status: true, marketingConsentAt: true },
    }));
    if (!existing) throw appError(status.NOT_FOUND, "Contact not found.");
    const email = input.email?.toLowerCase();
    const addressChanged = email !== undefined && email !== existing.email;
    const suppression = email === undefined
        ? null
        : await databaseOperation(() => prisma.suppression.findUnique({
            where: { organizationId_email: { organizationId, email } },
            select: { id: true },
        }));
    const consent = addressChanged && input.marketingConsent === undefined
        ? { marketingConsentAt: null, consentSource: null }
        : consentFields(input, existing.marketingConsentAt);
    return databaseOperation(() => prisma.contact.update({
        where: { id: contactId },
        data: {
            ...(email === undefined ? {} : { email }),
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.company === undefined ? {} : { company: input.company }),
            ...(input.jobTitle === undefined ? {} : { jobTitle: input.jobTitle }),
            ...(suppression ? { status: "SUPPRESSED" as const } : {}),
            ...consent,
        },
        select: CONTACT_FIELDS,
    }), "A contact with this email already exists in the organization.");
}

export async function archiveContact(organizationId: string, contactId: string): Promise<void> {
    const result = await databaseOperation(() => prisma.contact.updateMany({
        where: { id: contactId, organizationId },
        data: { status: "ARCHIVED", marketingConsentAt: null, consentSource: null },
    }));
    if (result.count === 0) throw appError(status.NOT_FOUND, "Contact not found.");
}

export async function importContacts(organizationId: string, csv: string) {
    await requireOrganization(organizationId);
    let rows: Array<Record<string, string>>;
    try {
        rows = parseCsv(csv, {
            bom: true,
            columns: (headers: string[]) => headers.map((header) => header.trim().toLowerCase()),
            skip_empty_lines: true,
            trim: true,
            max_record_size: 16 * 1024,
        }) as Array<Record<string, string>>;
    } catch {
        throw appError(status.BAD_REQUEST, "CSV could not be parsed.");
    }
    if (rows.length === 0 || rows.length > 10_000) {
        throw appError(status.BAD_REQUEST, "CSV must contain between 1 and 10,000 contact rows.");
    }
    const seen = new Set<string>();
    let duplicateRows = 0;
    const valid: Array<{
        organizationId: string;
        email: string;
        name: string | null;
        company: string | null;
        jobTitle: string | null;
        source: string;
        status: "ACTIVE" | "SUPPRESSED";
        marketingConsentAt: Date | null;
        consentSource: string | null;
    }> = [];
    const invalidRows: number[] = [];
    rows.forEach((row, index) => {
        const address = row.email?.trim().toLowerCase() ?? "";
        const normalizedConsent = row.marketingconsent?.trim().toLowerCase() ?? "";
        const hasConsent = ["true", "yes", "1"].includes(normalizedConsent);
        const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) && address.length <= 320;
        const consentSource = row.consentsource?.trim() || (hasConsent ? "csv-import" : null);
        if (!validEmail || (normalizedConsent && !["true", "yes", "1", "false", "no", "0"].includes(normalizedConsent))) {
            invalidRows.push(index + 2);
            return;
        }
        if (seen.has(address)) {
            duplicateRows += 1;
            return;
        }
        seen.add(address);
        valid.push({
            organizationId,
            email: address,
            name: row.name?.slice(0, 160) || null,
            company: row.company?.slice(0, 160) || null,
            jobTitle: row.jobtitle?.slice(0, 160) || null,
            source: "csv-import",
            status: "ACTIVE",
            marketingConsentAt: hasConsent ? new Date() : null,
            consentSource: hasConsent ? consentSource : null,
        });
    });
    if (invalidRows.length) {
        throw appError(status.BAD_REQUEST, `CSV contains invalid rows: ${invalidRows.slice(0, 20).join(", ")}${invalidRows.length > 20 ? "…" : ""}`);
    }
    const suppressedAddresses = new Set((await databaseOperation(() => prisma.suppression.findMany({
        where: { organizationId, email: { in: valid.map((contact) => contact.email) } },
        select: { email: true },
    }))).map((suppression) => suppression.email));
    for (const contact of valid) {
        if (suppressedAddresses.has(contact.email)) contact.status = "SUPPRESSED";
    }
    const created = await databaseOperation(() => prisma.contact.createMany({
        data: valid,
        skipDuplicates: true,
    }));
    return {
        created: created.count,
        duplicates: duplicateRows + valid.length - created.count,
        invalid: 0,
    };
}

export async function listContactLists(organizationId: string) {
    await requireOrganization(organizationId);
    return databaseOperation(() => prisma.contactList.findMany({
        where: { organizationId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        include: { _count: { select: { members: true } } },
    }));
}

export async function createContactList(organizationId: string, name: string) {
    await requireOrganization(organizationId);
    return databaseOperation(() => prisma.contactList.create({
        data: { organizationId, name },
        include: { _count: { select: { members: true } } },
    }), "A list with this name already exists in the organization.");
}

export async function updateContactList(organizationId: string, listId: string, name: string) {
    const list = await databaseOperation(() => prisma.contactList.findFirst({
        where: { id: listId, organizationId },
        select: { id: true },
    }));
    if (!list) throw appError(status.NOT_FOUND, "Contact list not found.");
    return databaseOperation(() => prisma.contactList.update({
        where: { id: listId },
        data: { name },
        include: { _count: { select: { members: true } } },
    }), "A list with this name already exists in the organization.");
}

export async function deleteContactList(organizationId: string, listId: string): Promise<void> {
    const result = await databaseOperation(() => prisma.contactList.deleteMany({
        where: { id: listId, organizationId },
    }));
    if (result.count === 0) throw appError(status.NOT_FOUND, "Contact list not found.");
}

export async function addContactsToList(organizationId: string, listId: string, contactIds: string[]) {
    const [list, count] = await databaseOperation(() => prisma.$transaction([
        prisma.contactList.findFirst({ where: { id: listId, organizationId }, select: { id: true } }),
        prisma.contact.count({ where: { organizationId, id: { in: contactIds } } }),
    ]));
    if (!list) throw appError(status.NOT_FOUND, "Contact list not found.");
    if (count !== contactIds.length) throw appError(status.NOT_FOUND, "One or more contacts were not found in this organization.");
    const result = await databaseOperation(() => prisma.contactListMember.createMany({
        data: contactIds.map((contactId) => ({ listId, contactId })),
        skipDuplicates: true,
    }));
    return { added: result.count };
}

export async function listContactsInList(
    organizationId: string,
    listId: string,
    query: { page: number; limit: number; search?: string },
) {
    const list = await databaseOperation(() => prisma.contactList.findFirst({
        where: { id: listId, organizationId },
        select: { id: true },
    }));
    if (!list) throw appError(status.NOT_FOUND, "Contact list not found.");
    const search = query.search?.trim();
    const where = {
        listId,
        contact: {
            organizationId,
            ...(search ? {
                OR: [
                    { email: { contains: search, mode: "insensitive" as const } },
                    { name: { contains: search, mode: "insensitive" as const } },
                ],
            } : {}),
        },
    };
    const [members, total] = await databaseOperation(() => prisma.$transaction([
        prisma.contactListMember.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: (query.page - 1) * query.limit,
            take: query.limit,
            select: { contact: { select: CONTACT_FIELDS } },
        }),
        prisma.contactListMember.count({ where }),
    ]));
    return {
        items: members.map((member) => member.contact),
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
    };
}

export async function removeContactFromList(organizationId: string, listId: string, contactId: string): Promise<void> {
    const result = await databaseOperation(() => prisma.contactListMember.deleteMany({
        where: {
            listId,
            contactId,
            list: { organizationId },
            contact: { organizationId },
        },
    }));
    if (result.count === 0) throw appError(status.NOT_FOUND, "Contact list membership not found.");
}

function sanitizeTemplateHtml(value: string): string {
    return sanitizeHtml(value, {
        allowedTags: sanitizeHtml.defaults.allowedTags.concat(["img"]),
        allowedAttributes: {
            ...sanitizeHtml.defaults.allowedAttributes,
            img: ["src", "alt", "width", "height"],
        },
        allowedSchemes: ["http", "https", "mailto"],
    });
}

export async function listEmailTemplates(organizationId: string) {
    await requireOrganization(organizationId);
    return databaseOperation(() => prisma.emailTemplate.findMany({
        where: { organizationId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }));
}

export async function createEmailTemplate(organizationId: string, input: EmailTemplateInput) {
    await requireOrganization(organizationId);
    return databaseOperation(() => prisma.emailTemplate.create({
        data: { organizationId, ...input, bodyHtml: sanitizeTemplateHtml(input.bodyHtml) },
    }));
}

export async function updateEmailTemplate(organizationId: string, templateId: string, input: Partial<EmailTemplateInput>) {
    const template = await databaseOperation(() => prisma.emailTemplate.findFirst({
        where: { id: templateId, organizationId },
        select: { id: true },
    }));
    if (!template) throw appError(status.NOT_FOUND, "Email template not found.");
    return databaseOperation(() => prisma.emailTemplate.update({
        where: { id: templateId },
        data: {
            ...input,
            ...(input.bodyHtml === undefined ? {} : { bodyHtml: sanitizeTemplateHtml(input.bodyHtml) }),
        },
    }));
}

export async function deleteEmailTemplate(organizationId: string, templateId: string): Promise<void> {
    const result = await databaseOperation(() => prisma.emailTemplate.deleteMany({
        where: { id: templateId, organizationId },
    }));
    if (result.count === 0) throw appError(status.NOT_FOUND, "Email template not found.");
}

async function validateCampaignReferences(organizationId: string, input: Pick<CampaignInput, "templateId" | "mailboxId" | "listIds">) {
    const [template, mailbox, lists] = await databaseOperation(() => prisma.$transaction([
        prisma.emailTemplate.findFirst({ where: { id: input.templateId, organizationId }, select: { id: true } }),
        prisma.mailbox.findFirst({ where: { id: input.mailboxId, organizationId }, select: { id: true } }),
        prisma.contactList.findMany({ where: { id: { in: input.listIds }, organizationId }, select: { id: true } }),
    ]));
    if (!template) throw appError(status.NOT_FOUND, "Email template not found in this organization.");
    if (!mailbox) throw appError(status.NOT_FOUND, "Mailbox not found in this organization.");
    if (lists.length !== input.listIds.length) throw appError(status.NOT_FOUND, "One or more contact lists were not found in this organization.");
}

export async function createCampaign(organizationId: string, createdById: string, input: CampaignInput) {
    await requireOrganization(organizationId);
    await validateCampaignReferences(organizationId, input);
    return databaseOperation(() => prisma.campaign.create({
        data: {
            organizationId,
            createdById,
            name: input.name,
            subjectLine: input.subjectLine,
            emailTemplateId: input.templateId,
            mailboxId: input.mailboxId,
            selectedLists: { create: input.listIds.map((listId) => ({ listId })) },
        },
        include: {
            emailTemplate: { select: { id: true, name: true, subject: true } },
            mailbox: { select: { id: true, email: true } },
            selectedLists: { include: { list: { select: { id: true, name: true } } } },
        },
    }));
}

export async function updateCampaign(organizationId: string, campaignId: string, input: CampaignUpdateInput) {
    const campaign = await databaseOperation(() => prisma.campaign.findFirst({
        where: { id: campaignId, organizationId, status: "DRAFT" },
        select: { id: true, emailTemplateId: true, mailboxId: true, selectedLists: { select: { listId: true } } },
    }));
    if (!campaign) throw appError(status.NOT_FOUND, "Draft campaign not found.");
    const merged = {
        templateId: input.templateId ?? campaign.emailTemplateId,
        mailboxId: input.mailboxId ?? campaign.mailboxId,
        listIds: input.listIds ?? campaign.selectedLists.map((item) => item.listId),
    };
    if (!merged.templateId || !merged.mailboxId || merged.listIds.length === 0) {
        throw appError(status.BAD_REQUEST, "Campaign requires a mailbox, template, and at least one recipient list.");
    }
    await validateCampaignReferences(organizationId, merged as Pick<CampaignInput, "templateId" | "mailboxId" | "listIds">);
    const { listIds, templateId, mailboxId, ...fields } = input;
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const updated = await transaction.campaign.update({
            where: { id: campaignId },
            data: {
                ...fields,
                ...(templateId ? { emailTemplateId: templateId } : {}),
                ...(mailboxId ? { mailboxId } : {}),
                ...(listIds ? {
                    selectedLists: {
                        deleteMany: {},
                        create: listIds.map((listId) => ({ listId })),
                    },
                } : {}),
            },
            include: {
                emailTemplate: { select: { id: true, name: true, subject: true } },
                mailbox: { select: { id: true, email: true } },
                selectedLists: { include: { list: { select: { id: true, name: true } } } },
            },
        });
        return updated;
    }), "Campaign could not be updated.");
}

export async function listCampaigns(organizationId: string, page: number, limit: number) {
    await requireOrganization(organizationId);
    const where = { organizationId };
    const [items, total] = await databaseOperation(() => prisma.$transaction([
        prisma.campaign.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: (page - 1) * limit,
            take: limit,
            include: {
                emailTemplate: { select: { id: true, name: true, subject: true } },
                mailbox: { select: { id: true, email: true } },
                selectedLists: { include: { list: { select: { id: true, name: true } } } },
                _count: { select: { recipients: true } },
            },
        }),
        prisma.campaign.count({ where }),
    ]));
    const campaignIds = items.map((item) => item.id);
    const grouped = campaignIds.length
        ? await databaseOperation(() => prisma.campaignRecipient.groupBy({
            by: ["campaignId", "status"],
            where: { campaignId: { in: campaignIds } },
            _count: { _all: true },
        }))
        : [];
    const counts = new Map<string, Record<string, number>>();
    for (const row of grouped) {
        const byStatus = counts.get(row.campaignId) ?? {};
        byStatus[row.status] = row._count._all;
        counts.set(row.campaignId, byStatus);
    }
    return {
        items: items.map((item) => ({ ...item, deliveryCounts: counts.get(item.id) ?? {} })),
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
    };
}

export async function getCampaign(organizationId: string, campaignId: string) {
    const campaign = await databaseOperation(() => prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        include: {
            emailTemplate: true,
            mailbox: { select: { id: true, email: true } },
            selectedLists: { include: { list: { select: { id: true, name: true } } } },
            _count: { select: { recipients: true } },
        },
    }));
    if (!campaign) throw appError(status.NOT_FOUND, "Campaign not found.");
    const deliveryCounts = await databaseOperation(() => prisma.campaignRecipient.groupBy({
        by: ["status"],
        where: { campaignId },
        _count: { _all: true },
    }));
    return {
        ...campaign,
        deliveryCounts: Object.fromEntries(deliveryCounts.map((item) => [item.status, item._count._all])),
    };
}

export async function previewCampaign(organizationId: string, campaignId: string) {
    const campaign = await databaseOperation(() => prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        include: {
            emailTemplate: true,
            selectedLists: { select: { listId: true } },
        },
    }));
    if (!campaign) throw appError(status.NOT_FOUND, "Campaign not found.");
    if (!campaign.emailTemplate) throw appError(status.CONFLICT, "Campaign has no email template.");
    const listIds = campaign.selectedLists.map((item) => item.listId);
    const listMembership = { listMemberships: { some: { listId: { in: listIds } } } };
    const [total, eligible] = await databaseOperation(() => prisma.$transaction([
        prisma.contact.count({
            where: { organizationId, ...listMembership, status: { not: "ARCHIVED" } },
        }),
        prisma.contact.count({
            where: {
                organizationId,
                ...listMembership,
                status: "ACTIVE",
                marketingConsentAt: { not: null },
                suppressions: { none: { organizationId } },
            },
        }),
    ]));
    return {
        id: campaign.id,
        subject: campaign.subjectLine ?? campaign.emailTemplate.subject,
        bodyHtml: sanitizeTemplateHtml(campaign.emailTemplate.bodyHtml),
        bodyText: campaign.emailTemplate.bodyText ?? sanitizeHtml(campaign.emailTemplate.bodyHtml, {
            allowedTags: [],
            allowedAttributes: {},
        }),
        eligibleRecipients: eligible,
        excludedRecipients: total - eligible,
        lists: listIds,
    };
}

export async function queueCampaign(organizationId: string, campaignId: string, scheduledAt?: Date) {
    const campaign = await databaseOperation(() => prisma.campaign.findFirst({
        where: { id: campaignId, organizationId, status: "DRAFT" },
        select: { id: true, scheduledAt: true },
    }));
    if (!campaign) throw appError(status.CONFLICT, "Only draft campaigns can be queued.");
    const preview = await previewCampaign(organizationId, campaignId);
    if (preview.eligibleRecipients === 0) throw appError(status.CONFLICT, "Campaign has no eligible, consented recipients.");
    const schedule = scheduledAt ?? campaign.scheduledAt ?? undefined;
    if (schedule && schedule.getTime() <= Date.now()) {
        throw appError(status.BAD_REQUEST, "Campaign schedule must be in the future.");
    }
    const nextStatus = schedule ? "SCHEDULED" : "QUEUED";
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const updated = await transaction.campaign.updateMany({
            where: { id: campaignId, organizationId, status: "DRAFT" },
            data: { status: nextStatus, scheduledAt: schedule ?? null },
        });
        if (updated.count !== 1) throw appError(status.CONFLICT, "Campaign was already queued or changed.");
        await transaction.campaignOutbox.create({
            data: {
                campaignId,
                type: "DISPATCH_CAMPAIGN",
                idempotencyKey: `campaign:${campaignId}`,
                availableAt: schedule ?? new Date(),
            },
        });
        return transaction.campaign.findFirstOrThrow({
            where: { id: campaignId, organizationId },
            select: { id: true, name: true, status: true, scheduledAt: true },
        });
    }), "Campaign has already been queued.");
}

export async function publicUnsubscribe(token: string): Promise<{ unsubscribed: true }> {
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const record = await databaseOperation(() => prisma.unsubscribeToken.findUnique({
        where: { tokenHash },
        select: {
            id: true,
            organizationId: true,
            contactId: true,
            expiresAt: true,
            usedAt: true,
            contact: { select: { email: true } },
        },
    }));
    if (!record || record.expiresAt.getTime() < Date.now()) {
        throw appError(status.NOT_FOUND, "Unsubscribe link is invalid or expired.");
    }
    if (record.usedAt) return { unsubscribed: true };
    await databaseOperation(() => prisma.$transaction(async (transaction) => {
        const claimed = await transaction.unsubscribeToken.updateMany({
            where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
            data: { usedAt: new Date() },
        });
        if (claimed.count === 0) {
            const current = await transaction.unsubscribeToken.findUnique({ where: { id: record.id }, select: { usedAt: true } });
            if (!current?.usedAt) throw appError(status.NOT_FOUND, "Unsubscribe link is invalid or expired.");
            return;
        }
        await transaction.contact.updateMany({
            where: { id: record.contactId, organizationId: record.organizationId },
            data: { status: "UNSUBSCRIBED", marketingConsentAt: null, consentSource: null },
        });
        await transaction.suppression.createMany({
            data: [{
                organizationId: record.organizationId,
                contactId: record.contactId,
                email: record.contact.email,
                reason: "UNSUBSCRIBE",
                source: "public-unsubscribe",
            }],
            skipDuplicates: true,
        });
        await transaction.campaignRecipient.updateMany({
            where: {
                contactId: record.contactId,
                campaign: { organizationId: record.organizationId },
                status: { in: ["PENDING", "QUEUED", "RETRYING", "PROCESSING"] },
            },
            data: { status: "UNSUBSCRIBED", lastErrorCode: "SUPPRESSED" },
        });
    }));
    return { unsubscribed: true };
}

interface UnsubscribeTokenContext {
    organizationId: string;
    contactId: string;
    campaignRecipientId: string;
}

function unsubscribeEncryptionKey(): Buffer {
    const keyHex = process.env.MAILHUB_UNSUBSCRIBE_TOKEN_KEY;
    if (!keyHex || !/^[0-9a-fA-F]{64}$/.test(keyHex)) {
        throw appError(status.SERVICE_UNAVAILABLE, "Marketing unsubscribe configuration is unavailable.");
    }
    return Buffer.from(keyHex, "hex");
}

function unsubscribeAad(context: UnsubscribeTokenContext): Buffer {
    return Buffer.from(JSON.stringify([
        "resurpass-marketing-unsubscribe",
        1,
        context.organizationId,
        context.contactId,
        context.campaignRecipientId,
    ]), "utf8");
}

export function createUnsubscribeToken(context: UnsubscribeTokenContext) {
    const token = randomBytes(32).toString("base64url");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", unsubscribeEncryptionKey(), nonce);
    cipher.setAAD(unsubscribeAad(context));
    const tokenCiphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    return {
        token,
        tokenHash,
        tokenCiphertext,
        tokenNonce: nonce,
        tokenAuthTag: cipher.getAuthTag(),
    };
}

export function decryptUnsubscribeToken(
    envelope: { tokenCiphertext: Uint8Array; tokenNonce: Uint8Array; tokenAuthTag: Uint8Array },
    context: UnsubscribeTokenContext,
): string {
    try {
        const decipher = createDecipheriv(
            "aes-256-gcm",
            unsubscribeEncryptionKey(),
            Buffer.from(envelope.tokenNonce),
        );
        decipher.setAAD(unsubscribeAad(context));
        decipher.setAuthTag(Buffer.from(envelope.tokenAuthTag));
        return Buffer.concat([
            decipher.update(Buffer.from(envelope.tokenCiphertext)),
            decipher.final(),
        ]).toString("utf8");
    } catch (error) {
        if (error instanceof AppError) throw error;
        throw appError(status.SERVICE_UNAVAILABLE, "Marketing unsubscribe token is unavailable.");
    }
}
