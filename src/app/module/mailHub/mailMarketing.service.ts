import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { parse as parseCsv } from "csv-parse/sync";
import sanitizeHtml from "sanitize-html";
import status from "http-status";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { envVars } from "@/app/config/env";
import { AppError } from "@/app/errorHelpers/AppError";
import { prisma } from "@/app/lib/prisma";
import { recordAudit } from "./auditLog";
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
    firstName: true,
    lastName: true,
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
    query: {
        page: number;
        limit: number;
        search?: string;
        status?: "ACTIVE" | "UNSUBSCRIBED" | "SUPPRESSED" | "ARCHIVED";
        listId?: string;
    },
) {
    await requireOrganization(organizationId);
    const search = query.search?.trim();
    const where = contactWhere(organizationId, {
        search,
        status: query.status,
        listId: query.listId,
    });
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

function contactWhere(
    organizationId: string,
    filters: {
        search?: string;
        status?: "ACTIVE" | "UNSUBSCRIBED" | "SUPPRESSED" | "ARCHIVED";
        listId?: string;
    },
) {
    const search = filters.search?.trim();
    return {
        organizationId,
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.listId
            ? { listMemberships: { some: { list: { id: filters.listId, organizationId } } } }
            : {}),
        ...(search
            ? {
                OR: [
                    { email: { contains: search, mode: "insensitive" as const } },
                    { name: { contains: search, mode: "insensitive" as const } },
                    { firstName: { contains: search, mode: "insensitive" as const } },
                    { lastName: { contains: search, mode: "insensitive" as const } },
                    { company: { contains: search, mode: "insensitive" as const } },
                ],
            }
            : {}),
    };
}

const CONTACT_EXPORT_LIMIT = 10_000;
const CONTACT_EXPORT_PAGE_SIZE = 500;
const CONTACT_EXPORT_HEADERS = [
    "email",
    "firstName",
    "lastName",
    "company",
    "jobTitle",
    "status",
    "marketingConsent",
    "consentSource",
    "createdAt",
];

export function escapeContactCsvCell(value: string): string {
    const safeValue = /^[=+\-@]/.test(value) ? `'${value}` : value;
    return `"${safeValue.replace(/"/g, '""')}"`;
}

export async function exportContactsCsv(
    organizationId: string,
    filters: {
        search?: string;
        status?: "ACTIVE" | "UNSUBSCRIBED" | "SUPPRESSED" | "ARCHIVED";
        listId?: string;
    },
): Promise<string> {
    await requireOrganization(organizationId);
    const where = contactWhere(organizationId, filters);
    const contacts: Array<{
        email: string;
        firstName: string | null;
        lastName: string | null;
        company: string | null;
        jobTitle: string | null;
        status: string;
        marketingConsentAt: Date | null;
        consentSource: string | null;
        createdAt: Date;
    }> = [];
    while (contacts.length < CONTACT_EXPORT_LIMIT) {
        const page = await databaseOperation(() => prisma.contact.findMany({
            where,
            select: {
                email: true,
                firstName: true,
                lastName: true,
                company: true,
                jobTitle: true,
                status: true,
                marketingConsentAt: true,
                consentSource: true,
                createdAt: true,
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: contacts.length,
            take: Math.min(CONTACT_EXPORT_PAGE_SIZE, CONTACT_EXPORT_LIMIT - contacts.length),
        }));
        contacts.push(...page);
        if (page.length < CONTACT_EXPORT_PAGE_SIZE) break;
    }

    return [
        CONTACT_EXPORT_HEADERS.map(escapeContactCsvCell).join(","),
        ...contacts.map((contact) => [
            contact.email,
            contact.firstName ?? "",
            contact.lastName ?? "",
            contact.company ?? "",
            contact.jobTitle ?? "",
            contact.status,
            contact.marketingConsentAt ? "true" : "false",
            contact.consentSource ?? "",
            contact.createdAt.toISOString(),
        ].map(escapeContactCsvCell).join(",")),
    ].join("\r\n");
}

function splitContactName(name: string | null | undefined): { firstName: string | null; lastName: string | null } {
    const trimmed = name?.trim() ?? "";
    const separator = trimmed.search(/\s/);
    return {
        firstName: (separator < 0 ? trimmed : trimmed.slice(0, separator)).slice(0, 160) || null,
        lastName: (separator < 0 ? "" : trimmed.slice(separator).trim()).slice(0, 160) || null,
    };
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
            name: input.name ?? ([input.firstName, input.lastName].filter(Boolean).join(" ") || null),
            firstName: input.firstName ?? splitContactName(input.name).firstName,
            lastName: input.lastName ?? splitContactName(input.name).lastName,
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
        select: {
            id: true,
            email: true,
            status: true,
            name: true,
            firstName: true,
            lastName: true,
            marketingConsentAt: true,
        },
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
    const firstName = input.firstName ?? (input.name === undefined ? existing.firstName : splitContactName(input.name).firstName);
    const lastName = input.lastName ?? (input.name === undefined ? existing.lastName : splitContactName(input.name).lastName);
    const name = input.name ?? (
        input.firstName !== undefined || input.lastName !== undefined
            ? [firstName, lastName].filter(Boolean).join(" ") || null
            : undefined
    );
    return databaseOperation(() => prisma.contact.update({
        where: { id: contactId },
        data: {
            ...(email === undefined ? {} : { email }),
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.firstName === undefined && input.name === undefined ? {} : { firstName }),
            ...(input.lastName === undefined && input.name === undefined ? {} : { lastName }),
            ...(name === undefined ? {} : { name }),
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

interface ParsedContactImport {
    email: string;
    name: string | null;
    firstName: string | null;
    lastName: string | null;
    company: string | null;
    jobTitle: string | null;
    marketingConsent: boolean;
    consentSource: string | null;
}

interface InvalidContactImportRow {
    row: number;
    reason: string;
}

export function contactImportConsentFields(
    marketingConsent: boolean,
    consentSource: string | null,
    importedAt: Date,
) {
    return {
        marketingConsentAt: marketingConsent ? importedAt : null,
        consentSource: marketingConsent ? consentSource : null,
    };
}

export function parseContactsCsv(csv: string): {
    contacts: ParsedContactImport[];
    duplicates: number;
    invalidRows: InvalidContactImportRow[];
} {
    let records: string[][];
    const recordLines: number[] = [];
    try {
        records = parseCsv(csv, {
            bom: true,
            skip_empty_lines: true,
            trim: true,
            max_record_size: 16 * 1024,
            relax_column_count: true,
            on_record: (record, info) => {
                const internalLineBreaks = record.reduce(
                    (total, field) => total + (field.match(/\r\n|\r|\n/g) ?? []).length,
                    0,
                );
                recordLines.push(Math.max(1, info.lines - internalLineBreaks));
                return record;
            },
        });
    } catch {
        throw appError(status.BAD_REQUEST, "CSV could not be parsed. Check its quoting and delimiters.");
    }
    if (records.length === 0 || records.length > 10_001) {
        throw appError(status.BAD_REQUEST, "CSV must contain between 1 and 10,000 contact rows.");
    }

    const aliases: Record<string, string> = {
        first_name: "firstname",
        last_name: "lastname",
        job_title: "jobtitle",
        marketing_consent: "marketingconsent",
        consent_source: "consentsource",
        created_at: "createdat",
    };
    const supportedHeaders = new Set([
        "email", "name", "firstname", "lastname", "company", "jobtitle",
        "marketingconsent", "consentsource", "status", "createdat",
    ]);
    const normalizeHeader = (header: string) => {
        const normalized = header.trim().replace(/^\uFEFF/, "").toLowerCase().replace(/[\s-]+/g, "_");
        return aliases[normalized] ?? normalized;
    };
    const firstRecord = records[0];
    const candidateHeaders = firstRecord.map(normalizeHeader);
    const headerLike = candidateHeaders.some((header) => supportedHeaders.has(header));
    const hasHeader = candidateHeaders.includes("email");
    if (headerLike && !hasHeader) {
        throw appError(status.BAD_REQUEST, "CSV must include an email column.");
    }

    const headers = hasHeader
        ? candidateHeaders
        : ["email", "firstname", "lastname", "company", "jobtitle", "marketingconsent", "consentsource"];
    if (hasHeader && candidateHeaders.some((header) => !supportedHeaders.has(header))) {
        throw appError(status.BAD_REQUEST, "CSV contains an unsupported column.");
    }
    if (hasHeader && new Set(headers).size !== headers.length) {
        throw appError(status.BAD_REQUEST, "CSV contains duplicate columns.");
    }
    const dataRecords = hasHeader ? records.slice(1) : records;
    if (dataRecords.length === 0 || dataRecords.length > 10_000) {
        throw appError(status.BAD_REQUEST, "CSV must contain between 1 and 10,000 contact rows.");
    }

    const seen = new Set<string>();
    let duplicates = 0;
    const contacts: ParsedContactImport[] = [];
    const invalidRows: InvalidContactImportRow[] = [];
    dataRecords.forEach((record, index) => {
        const rowNumber = recordLines[index + (hasHeader ? 1 : 0)] ?? index + (hasHeader ? 2 : 1);
        const values = Object.fromEntries(headers.map((header, index) => [header, record[index] ?? ""]));
        const addInvalid = (reason: string) => invalidRows.push({ row: rowNumber, reason });
        const unexpectedColumns = record.length > headers.length;
        if (unexpectedColumns) {
            addInvalid(`Expected at most ${headers.length} columns, but found ${record.length}.`);
            return;
        }

        const address = values.email?.trim().toLowerCase() ?? "";
        const normalizedConsent = values.marketingconsent?.trim().toLowerCase() ?? "";
        const hasConsent = ["true", "yes", "1"].includes(normalizedConsent);
        const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) && address.length <= 320;
        const reason = !address
            ? "Email address is required."
            : !validEmail
                ? "Email address is invalid."
                : normalizedConsent && !["true", "yes", "1", "false", "no", "0"].includes(normalizedConsent)
                    ? "Marketing consent must be true/yes/1 or false/no/0."
                    : hasConsent && !values.consentsource?.trim()
                        ? "A consent source is required when marketing consent is given."
                        : ["name", "firstname", "lastname", "company", "jobtitle"].some((key) => (values[key] ?? "").length > 160)
                            ? "Name, company, and job title fields must be 160 characters or fewer."
                            : (values.consentsource ?? "").length > 120
                                ? "Consent source must be 120 characters or fewer."
                                : null;
        if (reason) {
            addInvalid(reason);
            return;
        }
        if (seen.has(address)) {
            duplicates += 1;
            return;
        }
        seen.add(address);
        const legacyName = values.name?.trim() || null;
        const splitName = splitContactName(legacyName);
        const firstName = values.firstname?.trim() || splitName.firstName;
        const lastName = values.lastname?.trim() || splitName.lastName;
        contacts.push({
            email: address,
            name: legacyName ?? ([firstName, lastName].filter(Boolean).join(" ") || null),
            firstName,
            lastName,
            company: values.company?.trim() || null,
            jobTitle: values.jobtitle?.trim() || null,
            marketingConsent: hasConsent,
            consentSource: hasConsent ? values.consentsource.trim() : null,
        });
    });
    return { contacts, duplicates, invalidRows };
}

export async function importContacts(organizationId: string, csv: string) {
    await requireOrganization(organizationId);
    const parsed = parseContactsCsv(csv);
    const suppressedAddresses = new Set((await databaseOperation(() => prisma.suppression.findMany({
        where: { organizationId, email: { in: parsed.contacts.map((contact) => contact.email) } },
        select: { email: true },
    }))).map((suppression) => suppression.email));
    const importedAt = new Date();
    const created = await databaseOperation(() => prisma.contact.createMany({
        data: parsed.contacts.map((contact) => ({
            organizationId,
            email: contact.email,
            name: contact.name,
            firstName: contact.firstName,
            lastName: contact.lastName,
            company: contact.company,
            jobTitle: contact.jobTitle,
            source: "csv-import",
            status: suppressedAddresses.has(contact.email) ? "SUPPRESSED" : "ACTIVE",
            ...contactImportConsentFields(contact.marketingConsent, contact.consentSource, importedAt),
        })),
        skipDuplicates: true,
    }));
    return {
        created: created.count,
        duplicates: parsed.duplicates + parsed.contacts.length - created.count,
        invalid: parsed.invalidRows.length,
        invalidRows: parsed.invalidRows.slice(0, 100),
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

export function sanitizeMarketingTemplateHtml(value: string): string {
    return sanitizeHtml(value, {
        allowedTags: [
            "p", "br", "strong", "em", "u", "ul", "ol", "li", "blockquote",
            "a", "img", "h1", "h2", "h3",
        ],
        allowedAttributes: {
            a: ["href", "rel"],
            img: ["src", "alt", "width", "height"],
        },
        allowedSchemes: ["https"],
        allowedSchemesByTag: {
            a: ["https"],
            img: ["https"],
        },
        transformTags: {
            a: sanitizeHtml.simpleTransform("a", { rel: "noopener noreferrer" }, true),
        },
    });
}

export function generateCampaignPlainText(sanitizedHtml: string): string {
    const withLineBreaks = sanitizedHtml
        .replace(/<\s*br\s*\/?>/gi, "\n")
        .replace(/<\/\s*(p|li|blockquote|h[1-3])\s*>/gi, "\n");
    return sanitizeHtml(withLineBreaks, { allowedTags: [], allowedAttributes: {} })
        .replace(/&nbsp;|&#160;/gi, " ")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

export function assertCampaignQueueRequirements(input: {
    mailboxId: string | null;
    listCount: number;
    subjectLine: string | null;
    bodyHtml: string | null;
}): void {
    if (!input.mailboxId) throw appError(status.CONFLICT, "Campaign needs a sender mailbox.");
    if (input.listCount < 1) throw appError(status.CONFLICT, "Campaign needs at least one contact list.");
    if (!input.subjectLine?.trim()) throw appError(status.CONFLICT, "Campaign needs a subject.");
    if (!input.bodyHtml?.trim()) throw appError(status.CONFLICT, "Campaign needs an email body.");
}

export function campaignOrganizationScope(organizationId: string, campaignId: string) {
    return { id: campaignId, organizationId };
}

function campaignHtmlContent(bodyHtml: string, bodyText?: string) {
    if (Buffer.byteLength(bodyHtml, "utf8") > 1024 * 1024) {
        throw appError(status.BAD_REQUEST, "Campaign email body must be no larger than 1 MB.");
    }
    const sanitizedHtml = sanitizeMarketingTemplateHtml(bodyHtml);
    return {
        bodyHtml: sanitizedHtml,
        bodyText: bodyText === undefined
            ? generateCampaignPlainText(sanitizedHtml)
            : bodyText,
    };
}

export interface MarketingTemplateVariables {
    firstName?: string | null;
    lastName?: string | null;
    email?: string | null;
    company?: string | null;
}

export function renderMarketingTemplate(
    content: string,
    variables: MarketingTemplateVariables,
    html = false,
): string {
    const values: Record<string, string> = {
        firstName: variables.firstName?.trim() ?? "",
        lastName: variables.lastName?.trim() ?? "",
        email: variables.email?.trim() ?? "",
        company: variables.company?.trim() ?? "",
    };
    return content.replace(/\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g, (_match, variable: string) => {
        const value = values[variable] ?? "";
        return html
            ? value.replace(/[&<>"']/g, (character) => ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                "\"": "&quot;",
                "'": "&#39;",
            })[character]!)
            : value;
    });
}

function renderMarketingHtmlAsText(html: string): string {
    return html
        .replace(/<\s*br\s*\/?>/gi, "\n")
        .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
}

export function renderCampaignEmail(
    template: { subject: string; bodyHtml: string; bodyText: string | null },
    subjectLine: string | null,
    variables: MarketingTemplateVariables,
    unsubscribeUrl: string,
    options: { test?: boolean } = {},
) {
    const bodyHtml = renderMarketingTemplate(
        sanitizeMarketingTemplateHtml(template.bodyHtml),
        variables,
        true,
    );
    const bodyText = template.bodyText
        ? renderMarketingTemplate(template.bodyText, variables)
        : renderMarketingHtmlAsText(bodyHtml);
    const subject = renderMarketingTemplate(subjectLine ?? template.subject, variables)
        .replace(/[\r\n]/g, " ");
    const html = options.test
        ? `${bodyHtml}<hr><p>This is a test email. <a href="${unsubscribeUrl}">Test unsubscribe link (inactive)</a></p>`
        : `${bodyHtml}<hr><p>You received this email because you consented to marketing messages. <a href="${unsubscribeUrl}">Unsubscribe</a></p>`;
    const text = options.test
        ? `${bodyText}\n\nThis is a test email. The unsubscribe link is inactive: ${unsubscribeUrl}`
        : `${bodyText}\n\nUnsubscribe: ${unsubscribeUrl}`;
    return {
        subject: options.test ? `[Test] ${subject}` : subject,
        html,
        text,
    };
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
        data: { organizationId, ...input, bodyHtml: sanitizeMarketingTemplateHtml(input.bodyHtml) },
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
            ...(input.bodyHtml === undefined ? {} : { bodyHtml: sanitizeMarketingTemplateHtml(input.bodyHtml) }),
        },
    }));
}

export async function deleteEmailTemplate(organizationId: string, templateId: string): Promise<void> {
    const result = await databaseOperation(() => prisma.emailTemplate.deleteMany({
        where: { id: templateId, organizationId },
    }));
    if (result.count === 0) throw appError(status.NOT_FOUND, "Email template not found.");
}

async function validateCampaignReferences(
    organizationId: string,
    input: Pick<CampaignInput, "templateId" | "mailboxId" | "listIds">,
) {
    const [template, mailbox, lists] = await databaseOperation(() => prisma.$transaction(async (transaction) => Promise.all([
        input.templateId
            ? transaction.emailTemplate.findFirst({ where: { id: input.templateId, organizationId }, select: { id: true } })
            : null,
        input.mailboxId
            ? transaction.mailbox.findFirst({ where: { id: input.mailboxId, organizationId }, select: { id: true } })
            : null,
        transaction.contactList.findMany({ where: { id: { in: input.listIds }, organizationId }, select: { id: true } }),
    ])));
    if (input.templateId && !template) throw appError(status.NOT_FOUND, "Email template not found in this organization.");
    if (input.mailboxId && !mailbox) throw appError(status.NOT_FOUND, "Mailbox not found in this organization.");
    if (lists.length !== input.listIds.length) throw appError(status.NOT_FOUND, "One or more contact lists were not found in this organization.");
}

export async function createCampaign(organizationId: string, createdById: string, input: CampaignInput) {
    await requireOrganization(organizationId);
    await validateCampaignReferences(organizationId, input);
    const body = input.bodyHtml === undefined
        ? undefined
        : campaignHtmlContent(input.bodyHtml, input.bodyText);
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const template = body
            ? await transaction.emailTemplate.create({
                data: {
                    organizationId,
                    name: input.name,
                    subject: input.subjectLine ?? "",
                    ...body,
                },
                select: { id: true },
            })
            : null;
        return transaction.campaign.create({
            data: {
                organizationId,
                createdById,
                name: input.name,
                subjectLine: input.subjectLine ?? null,
                emailTemplateId: template?.id ?? input.templateId ?? null,
                mailboxId: input.mailboxId ?? null,
                scheduledAt: input.scheduledAt,
                selectedLists: { create: input.listIds.map((listId) => ({ listId })) },
            },
            include: {
                emailTemplate: { select: { id: true, name: true, subject: true } },
                mailbox: { select: { id: true, email: true } },
                selectedLists: { include: { list: { select: { id: true, name: true } } } },
            },
        });
    }));
}

export async function updateCampaign(organizationId: string, campaignId: string, input: CampaignUpdateInput) {
    const campaign = await databaseOperation(() => prisma.campaign.findFirst({
        where: { ...campaignOrganizationScope(organizationId, campaignId), status: "DRAFT" },
        select: {
            id: true,
            name: true,
            emailTemplateId: true,
            emailTemplate: { select: { subject: true, bodyHtml: true, bodyText: true } },
            mailboxId: true,
            selectedLists: { select: { listId: true } },
        },
    }));
    if (!campaign) throw appError(status.NOT_FOUND, "Draft campaign not found.");
    const merged = {
        templateId: input.templateId ?? campaign.emailTemplateId ?? undefined,
        mailboxId: input.mailboxId === undefined ? campaign.mailboxId : input.mailboxId,
        listIds: input.listIds ?? campaign.selectedLists.map((item) => item.listId),
    };
    await validateCampaignReferences(organizationId, merged);
    const { listIds, templateId, mailboxId, bodyHtml, bodyText, ...fields } = input;
    const content = bodyHtml === undefined && bodyText === undefined
        ? undefined
        : (() => {
            const existingHtml = campaign.emailTemplate?.bodyHtml;
            if (bodyHtml === undefined && !existingHtml) {
                throw appError(status.BAD_REQUEST, "Campaign email body is required.");
            }
            return campaignHtmlContent(
                bodyHtml ?? existingHtml!,
                bodyText ?? (bodyHtml === undefined ? campaign.emailTemplate?.bodyText ?? undefined : undefined),
            );
        })();
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        let emailTemplateId = templateId ?? undefined;
        if (content) {
            let canUpdateTemplate = false;
            if (campaign.emailTemplateId) {
                const references = await transaction.campaign.count({
                    where: { emailTemplateId: campaign.emailTemplateId },
                });
                canUpdateTemplate = references === 1 && (templateId === undefined || templateId === campaign.emailTemplateId);
            }
            if (canUpdateTemplate && campaign.emailTemplateId) {
                await transaction.emailTemplate.update({
                    where: { id: campaign.emailTemplateId },
                    data: {
                        name: fields.name ?? campaign.name,
                        subject: fields.subjectLine ?? campaign.emailTemplate?.subject ?? "",
                        ...content,
                    },
                });
                emailTemplateId = campaign.emailTemplateId;
            } else {
                const template = await transaction.emailTemplate.create({
                    data: {
                        organizationId,
                        name: fields.name ?? campaign.name,
                        subject: fields.subjectLine ?? campaign.emailTemplate?.subject ?? "",
                        ...content,
                    },
                    select: { id: true },
                });
                emailTemplateId = template.id;
            }
        }
        const updated = await transaction.campaign.update({
            where: { id: campaignId },
            data: {
                ...fields,
                ...(emailTemplateId ? { emailTemplateId } : {}),
                ...(mailboxId === undefined ? {} : { mailboxId }),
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

export async function readDashboardMetric<T>(
    sections: string[],
    operation: () => Promise<T>,
    fallback: T,
    degradedMetrics: Set<string>,
): Promise<T> {
    try {
        return await operation();
    } catch {
        sections.forEach((section) => degradedMetrics.add(section));
        return fallback;
    }
}

export async function getDashboardData(organizationId: string) {
    await requireOrganization(organizationId);
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
    const historyStart = new Date(today.getTime() - 13 * 24 * 60 * 60 * 1000);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const degradedMetrics = new Set<string>();
    const [eligibleContacts, suppressedContacts, campaignsThisMonth, sendingCampaigns, submittedToday,
        suppressionCounts, mailboxes, failedCount, activeCampaign, submittedByDay, failedByDay, settings] =
        await Promise.all([
            readDashboardMetric(["eligibleContacts"], () => prisma.contact.count({
                where: {
                    organizationId,
                    status: "ACTIVE",
                    marketingConsentAt: { not: null },
                    suppressions: { none: { organizationId } },
                },
            }), 0, degradedMetrics),
            readDashboardMetric(["suppressedContacts"], () => prisma.suppression.count({ where: { organizationId } }), 0, degradedMetrics),
            readDashboardMetric(["campaignsThisMonth"], () => prisma.campaign.count({ where: { organizationId, createdAt: { gte: monthStart } } }), 0, degradedMetrics),
            readDashboardMetric(["sendingCampaigns"], () => prisma.campaign.count({ where: { organizationId, status: "RUNNING" } }), 0, degradedMetrics),
            readDashboardMetric(["submittedToday"], () => prisma.campaignRecipient.count({
                where: {
                    campaign: { organizationId },
                    sentAt: { gte: today, lt: tomorrow },
                    status: { in: ["SENT", "OPENED", "CLICKED", "REPLIED"] },
                },
            }), 0, degradedMetrics),
            readDashboardMetric(["suppressionSummary"], () => prisma.suppression.groupBy({
                by: ["reason"],
                where: { organizationId },
                _count: { _all: true },
            }), [], degradedMetrics),
            readDashboardMetric(["attentionItems", "mailboxHealth"], () => prisma.mailbox.findMany({
                where: { organizationId },
                orderBy: { createdAt: "asc" },
                select: { id: true, email: true, connectionStatus: true, lastVerifiedAt: true },
            }), [], degradedMetrics),
            readDashboardMetric(["attentionItems"], () => prisma.campaignRecipient.count({
                where: { campaign: { organizationId }, status: { in: ["FAILED", "BOUNCED"] } },
            }), 0, degradedMetrics),
            readDashboardMetric(["runningCampaign"], () => prisma.campaign.findFirst({
                where: { organizationId, status: "RUNNING" },
                orderBy: { startedAt: "asc" },
                select: { id: true, name: true, mailbox: { select: { email: true } }, _count: { select: { recipients: true } } },
            }), null, degradedMetrics),
            readDashboardMetric(["sendingHistory"], () => prisma.$queryRaw<Array<{ date: Date; count: bigint }>>(Prisma.sql`
                SELECT date_trunc('day', r."sentAt") AS date, COUNT(*) AS count
                FROM "campaign_recipient" r
                INNER JOIN "campaign" c ON c."id" = r."campaignId"
                WHERE c."organizationId" = ${organizationId}
                  AND r."sentAt" >= ${historyStart}
                  AND r."status" IN ('SENT', 'OPENED', 'CLICKED', 'REPLIED')
                GROUP BY 1
            `), [], degradedMetrics),
            readDashboardMetric(["sendingHistory"], () => prisma.$queryRaw<Array<{ date: Date; count: bigint }>>(Prisma.sql`
                SELECT date_trunc('day', r."startedAt") AS date, COUNT(*) AS count
                FROM "campaign_recipient" r
                INNER JOIN "campaign" c ON c."id" = r."campaignId"
                WHERE c."organizationId" = ${organizationId}
                  AND r."startedAt" >= ${historyStart}
                  AND r."status" IN ('FAILED', 'BOUNCED')
                GROUP BY 1
            `), [], degradedMetrics),
            readDashboardMetric(["providerDailyLimit", "runningCampaign"], () => prisma.mailHubSettings.findUnique({
                where: { organizationId },
                select: { dailySendLimit: true, ratePerMinute: true },
            }), null, degradedMetrics),
        ]);
    const submittedMap = new Map(submittedByDay.map((entry) => [entry.date.toISOString().slice(0, 10), Number(entry.count)]));
    const failedMap = new Map(failedByDay.map((entry) => [entry.date.toISOString().slice(0, 10), Number(entry.count)]));
    const sendingHistory = Array.from({ length: 14 }, (_, index) => {
        const date = new Date(historyStart.getTime() + index * 24 * 60 * 60 * 1000);
        const key = date.toISOString().slice(0, 10);
        return { date: key, submitted: submittedMap.get(key) ?? 0, failed: failedMap.get(key) ?? 0 };
    });
    const campaignCounts = activeCampaign
        ? await readDashboardMetric(["runningCampaign"], () => prisma.campaignRecipient.groupBy({
            by: ["status"],
            where: { campaignId: activeCampaign.id },
            _count: { _all: true },
        }), [], degradedMetrics)
        : [];
    const counts = Object.fromEntries(campaignCounts.map((entry) => [entry.status, entry._count._all]));
    const attentionItems = [
        ...(failedCount > 0 ? [{
            id: "failed-emails",
            type: "failed-emails" as const,
            title: "Campaign deliveries failed",
            description: `${failedCount} campaign emails failed delivery.`,
            actionLabel: "Review campaigns",
            href: "/mail-hub/campaigns",
        }] : []),
        ...mailboxes.filter((mailbox) => ["AUTH_FAILED", "ERROR", "DISCONNECTED"].includes(mailbox.connectionStatus)).map((mailbox) => ({
            id: `mailbox-${mailbox.id}`,
            type: "mailbox-login" as const,
            title: "Mailbox connection needs attention",
            description: `${mailbox.email} is not connected.`,
            actionLabel: "Review mailbox",
            href: "/mail-hub/email-accounts",
        })),
    ];
    const suppressionByReason = new Map(suppressionCounts.map((item) => [item.reason, item._count._all]));
    return {
        degradedMetrics: [...degradedMetrics],
        summary: {
            unreadEmails: null,
            eligibleContacts,
            suppressedContacts,
            campaignsThisMonth,
            sendingCampaigns,
            submittedToday,
            providerDailyLimit: settings?.dailySendLimit ?? null,
        },
        sendingHistory,
        runningCampaign: activeCampaign ? {
            id: activeCampaign.id,
            name: activeCampaign.name,
            sender: activeCampaign.mailbox?.email ?? "No mailbox",
            ratePerMinute: settings?.ratePerMinute ?? envVars.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? 60,
            eligible: activeCampaign._count.recipients,
            queued: (counts.PENDING ?? 0) + (counts.QUEUED ?? 0) + (counts.PROCESSING ?? 0) + (counts.RETRYING ?? 0),
            submitted: (counts.SENT ?? 0) + (counts.OPENED ?? 0) + (counts.CLICKED ?? 0) + (counts.REPLIED ?? 0),
            failed: (counts.FAILED ?? 0) + (counts.BOUNCED ?? 0),
        } : null,
        attentionItems,
        mailboxHealth: mailboxes.map((mailbox) => ({
            id: mailbox.id,
            address: mailbox.email,
            lastVerifiedAt: mailbox.lastVerifiedAt?.toISOString() ?? null,
            unread: null,
            status: mailbox.connectionStatus === "CONNECTED" ? "Connected" : mailbox.connectionStatus,
        })),
        suppressionSummary: {
            unsubscribed: suppressionByReason.get("UNSUBSCRIBE") ?? 0,
            bounced: suppressionByReason.get("BOUNCE") ?? 0,
            invalid: 0,
        },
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
    const [total, eligible, sample] = await databaseOperation(() => prisma.$transaction([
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
        prisma.contact.findFirst({
            where: {
                organizationId,
                ...listMembership,
                status: "ACTIVE",
                marketingConsentAt: { not: null },
                suppressions: { none: { organizationId } },
            },
            orderBy: { email: "asc" },
            select: { email: true, name: true, firstName: true, lastName: true, company: true },
        }),
    ]));
    const variables = {
        email: sample?.email ?? "",
        firstName: sample?.firstName ?? splitContactName(sample?.name).firstName ?? "",
        lastName: sample?.lastName ?? splitContactName(sample?.name).lastName ?? "",
        company: sample?.company ?? "",
    };
    const bodyHtml = renderMarketingTemplate(
        sanitizeMarketingTemplateHtml(campaign.emailTemplate.bodyHtml),
        variables,
        true,
    );
    const bodyText = campaign.emailTemplate.bodyText
        ? renderMarketingTemplate(campaign.emailTemplate.bodyText, variables)
        : sanitizeHtml(bodyHtml, { allowedTags: [], allowedAttributes: {} });
    return {
        id: campaign.id,
        subject: renderMarketingTemplate(campaign.subjectLine ?? campaign.emailTemplate.subject, variables)
            .replace(/[\r\n]/g, " "),
        bodyHtml,
        bodyText,
        previewRecipient: sample?.email ?? null,
        eligibleRecipients: eligible,
        excludedRecipients: total - eligible,
        lists: listIds,
    };
}

export async function queueCampaign(organizationId: string, campaignId: string, scheduledAt?: Date) {
    const campaign = await databaseOperation(() => prisma.campaign.findFirst({
        where: { id: campaignId, organizationId, status: "DRAFT" },
        select: {
            id: true,
            scheduledAt: true,
            mailboxId: true,
            subjectLine: true,
            emailTemplate: { select: { subject: true, bodyHtml: true } },
            selectedLists: { select: { id: true } },
        },
    }));
    if (!campaign) throw appError(status.CONFLICT, "Only draft campaigns can be queued.");
    assertCampaignQueueRequirements({
        mailboxId: campaign.mailboxId,
        listCount: campaign.selectedLists.length,
        subjectLine: campaign.subjectLine ?? campaign.emailTemplate?.subject ?? null,
        bodyHtml: campaign.emailTemplate?.bodyHtml ?? null,
    });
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

export async function cancelCampaign(organizationId: string, campaignId: string) {
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const canceled = await transaction.campaign.updateMany({
            where: {
                id: campaignId,
                organizationId,
                status: { in: ["DRAFT", "SCHEDULED", "QUEUED", "RUNNING", "PAUSED"] },
            },
            data: { status: "CANCELED", completedAt: new Date() },
        });
        if (canceled.count !== 1) {
            const campaign = await transaction.campaign.findFirst({
                where: { id: campaignId, organizationId },
                select: { id: true },
            });
            if (!campaign) throw appError(status.NOT_FOUND, "Campaign not found.");
            throw appError(status.CONFLICT, "Campaign can no longer be canceled.");
        }
        await transaction.campaignRecipient.updateMany({
            where: {
                campaignId,
                status: { in: ["PENDING", "QUEUED", "PROCESSING", "RETRYING"] },
            },
            data: { status: "CANCELED", lastErrorCode: "CAMPAIGN_CANCELED" },
        });
        await transaction.campaignOutbox.updateMany({
            where: { campaignId, status: { in: ["PENDING", "PROCESSING"] } },
            data: { status: "PUBLISHED", lastErrorCode: "CAMPAIGN_CANCELED" },
        });
        return transaction.campaign.findFirstOrThrow({
            where: { id: campaignId, organizationId },
            select: { id: true, name: true, status: true, scheduledAt: true },
        });
    }), "Campaign could not be canceled.");
}

export async function pauseCampaign(organizationId: string, campaignId: string) {
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const paused = await transaction.campaign.updateMany({
            where: {
                id: campaignId,
                organizationId,
                status: { in: ["SCHEDULED", "QUEUED", "RUNNING"] },
            },
            data: { status: "PAUSED" },
        });
        if (paused.count !== 1) {
            const campaign = await transaction.campaign.findFirst({
                where: { id: campaignId, organizationId },
                select: { id: true },
            });
            if (!campaign) throw appError(status.NOT_FOUND, "Campaign not found.");
            throw appError(status.CONFLICT, "Campaign cannot be paused in its current state.");
        }
        return transaction.campaign.findFirstOrThrow({
            where: { id: campaignId, organizationId },
            select: { id: true, name: true, status: true, scheduledAt: true },
        });
    }), "Campaign could not be paused.");
}

export async function resumeCampaign(organizationId: string, campaignId: string) {
    const preview = await previewCampaign(organizationId, campaignId);
    if (preview.eligibleRecipients === 0) {
        throw appError(status.CONFLICT, "Campaign has no eligible, consented recipients.");
    }
    const campaign = await databaseOperation(() => prisma.campaign.findFirst({
        where: { id: campaignId, organizationId, status: "PAUSED" },
        select: { id: true, scheduledAt: true },
    }));
    if (!campaign) throw appError(status.CONFLICT, "Campaign is not paused.");
    const scheduledAt = campaign.scheduledAt && campaign.scheduledAt.getTime() > Date.now()
        ? campaign.scheduledAt
        : null;
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const resumed = await transaction.campaign.updateMany({
            where: { id: campaignId, organizationId, status: "PAUSED" },
            data: { status: scheduledAt ? "SCHEDULED" : "RUNNING" },
        });
        if (resumed.count !== 1) {
            const campaign = await transaction.campaign.findFirst({
                where: { id: campaignId, organizationId },
                select: { id: true },
            });
            if (!campaign) throw appError(status.NOT_FOUND, "Campaign not found.");
            throw appError(status.CONFLICT, "Campaign is not paused.");
        }
        await transaction.campaignOutbox.create({
            data: {
                campaignId,
                type: "DISPATCH_CAMPAIGN",
                idempotencyKey: `campaign:${campaignId}:resume:${randomUUID()}`,
                availableAt: scheduledAt ?? new Date(),
            },
        });
        return transaction.campaign.findFirstOrThrow({
            where: { id: campaignId, organizationId },
            select: { id: true, name: true, status: true, scheduledAt: true },
        });
    }), "Campaign could not be resumed.");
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
    recordAudit({
        organizationId: record.organizationId,
        action: "public_unsubscribe.processed",
        entityType: "contact",
        entityId: record.contactId,
    });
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
    const keyHex = envVars.MAILHUB_UNSUBSCRIBE_TOKEN_KEY;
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
