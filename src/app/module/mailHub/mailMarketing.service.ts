import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { parse as parseCsv } from "csv-parse/sync";
import sanitizeHtml from "sanitize-html";
import status from "http-status";
import { Prisma } from "../../../../prisma/generated/prisma/client";
import { CampaignStatus } from "../../../../prisma/generated/prisma/enums";
import { envVars } from "@/app/config/env";
import { resolveCampaignSendLimits } from "./mailHubSendLimits";
import { getCustomerMailHubQuotas } from "./mailHubUsage.service";
import { AppError } from "@/app/errorHelpers/AppError";
import { validateMailboxConnectionConfig } from "@/app/lib/mailboxConfig";
import { prisma } from "@/app/lib/prisma";
import { recordAudit } from "./auditLog";
import { MailboxEmailService } from "./mailbox.email.service";
import { validateCampaignPublicOrigin } from "./campaignWorkerPolicy";
import {
    CAMPAIGN_SNAPSHOT_BATCH_SIZE,
    createCampaignSnapshot,
    emptyRecipientEligibilityBreakdown,
    evaluateRecipientEligibility,
    isValidCampaignEmail,
    type CampaignSnapshotTransaction,
} from "./campaignSnapshot";
import {
    campaignDeliveryEvidenceCountsQuery,
    campaignTrackingAnalyticsQuery,
    summarizeCampaignTrackingAnalytics,
    type CampaignTrackingAnalyticsRow,
} from "./campaignTrackingAnalytics";
import {
    activeWorkerCampaignsForOrganization,
    aggregateSyncedMailboxUnreadCounts,
    buildCampaignDailyActivity,
    buildDashboardAttentionItems,
    buildDailySendingHistory,
    campaignAnalyticsCounts,
    campaignDashboardCounts,
    campaignDeliveryCountsByCampaign,
    campaignDeliveryStatusBreakdown,
    campaignDeliveryStatusCounts,
    dashboardDateWindow,
    type DashboardAttentionItem,
} from "./campaignMetrics";
import { assertCampaignQueueAvailable, getCampaignQueueState } from "./campaignQueue";
import type {
    CampaignInput,
    CampaignUpdateInput,
    CampaignAnalyticsInput,
    CampaignPerformanceInput,
    ContactInput,
    ContactUpdateInput,
    EmailTemplateInput,
} from "./mailMarketing.validation";

export const campaignDeliveryCapabilities = {
    confirmedDelivery: envVars.MAILHUB_BOUNCE_POLLING_ENABLED,
    bounceClassification: envVars.MAILHUB_BOUNCE_POLLING_ENABLED,
} as const;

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
    emailVerifiedAt: true,
    createdAt: true,
} as const;

const CONTACT_EMAIL_VERIFICATION_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const CONTACT_EMAIL_VERIFICATION_RESEND_COOLDOWN_MS = 60 * 1000;
const CONTACT_EMAIL_VERIFICATION_REQUEST_LIMIT = 5;
const CONTACT_EMAIL_VERIFICATION_REQUEST_WINDOW_MS = 60 * 60 * 1000;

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

interface EligibleContactSummary {
    eligible: number;
    inactive: number;
    missingConsent: number;
    suppressed: number;
    invalidAddress: number;
    duplicateListMemberships: number;
}

async function countEligibleContacts(organizationId: string): Promise<EligibleContactSummary> {
    let cursor: string | undefined;
    const summary: EligibleContactSummary = {
        eligible: 0,
        inactive: 0,
        missingConsent: 0,
        suppressed: 0,
        invalidAddress: 0,
        duplicateListMemberships: 0,
    };
    while (true) {
        const contacts = await prisma.contact.findMany({
            where: { organizationId },
            orderBy: { id: "asc" },
            take: CAMPAIGN_SNAPSHOT_BATCH_SIZE,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            select: {
                id: true,
                email: true,
                status: true,
                marketingConsentAt: true,
                suppressions: {
                    where: { organizationId },
                    select: { id: true },
                },
            },
        });
        for (const contact of contacts) {
            if (contact.status !== "ACTIVE") {
                summary.inactive += 1;
            } else if (!contact.marketingConsentAt) {
                summary.missingConsent += 1;
            } else if (contact.suppressions.length > 0) {
                summary.suppressed += 1;
            } else if (!isValidCampaignEmail(contact.email)) {
                summary.invalidAddress += 1;
            } else {
                summary.eligible += 1;
            }
        }
        if (contacts.length < CAMPAIGN_SNAPSHOT_BATCH_SIZE) break;
        cursor = contacts[contacts.length - 1].id;
    }
    const memberships = await prisma.contactListMember.groupBy({
        by: ["contactId"],
        where: { contact: { organizationId } },
        _count: { _all: true },
    });
    summary.duplicateListMemberships = memberships.reduce(
        (total, membership) => total + Math.max(0, membership._count._all - 1),
        0,
    );
    return summary;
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

export function contactConsentFields(
    input: { marketingConsent?: boolean; consentSource?: string },
    previousAt: Date | null | undefined,
    options: {
        suppressionReason?: string;
        existingStatus?: string;
        addressChanged?: boolean;
    } = {},
) {
    if (
        options.suppressionReason === "UNSUBSCRIBE" ||
        options.existingStatus === "UNSUBSCRIBED" ||
        options.addressChanged && input.marketingConsent === undefined
    ) {
        return { marketingConsentAt: null, consentSource: null };
    }
    return consentFields(input, previousAt);
}

export async function listContacts(
    organizationId: string,
    query: {
        page: number;
        limit: number;
        search?: string;
        status?: "ACTIVE" | "UNSUBSCRIBED" | "SUPPRESSED" | "ARCHIVED";
        listId?: string;
        verification?: "verified" | "not_verified";
    },
) {
    await requireOrganization(organizationId);
    const search = query.search?.trim();
    const where = contactWhere(organizationId, {
        search,
        status: query.status,
        listId: query.listId,
        verification: query.verification,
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

export function contactWhere(
    organizationId: string,
    filters: {
        search?: string;
        status?: "ACTIVE" | "UNSUBSCRIBED" | "SUPPRESSED" | "ARCHIVED";
        listId?: string;
        verification?: "verified" | "not_verified";
    },
) {
    const search = filters.search?.trim();
    return {
        organizationId,
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.verification
            ? {
                emailVerifiedAt: filters.verification === "verified" ? { not: null } : null,
            }
            : {}),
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
    "verificationStatus",
    "verifiedAt",
];

export function escapeContactCsvCell(value: string): string {
    const safeValue = /^[=+\-@]/.test(value) ? `'${value}` : value;
    return `"${safeValue.replace(/"/g, '""')}"`;
}

type ContactExportRow = {
    email: string;
    firstName: string | null;
    lastName: string | null;
    company: string | null;
    jobTitle: string | null;
    status: string;
    marketingConsentAt: Date | null;
    consentSource: string | null;
    createdAt: Date;
    emailVerifiedAt: Date | null;
};

export function serializeContactsCsv(contacts: ContactExportRow[]): string {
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
            contact.emailVerifiedAt ? "verified" : "not_verified",
            contact.emailVerifiedAt?.toISOString() ?? "",
        ].map(escapeContactCsvCell).join(",")),
    ].join("\r\n");
}

export async function exportContactsCsv(
    organizationId: string,
    filters: {
        search?: string;
        status?: "ACTIVE" | "UNSUBSCRIBED" | "SUPPRESSED" | "ARCHIVED";
        listId?: string;
        verification?: "verified" | "not_verified";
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
        emailVerifiedAt: Date | null;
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
                emailVerifiedAt: true,
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: contacts.length,
            take: Math.min(CONTACT_EXPORT_PAGE_SIZE, CONTACT_EXPORT_LIMIT - contacts.length),
        }));
        contacts.push(...page);
        if (page.length < CONTACT_EXPORT_PAGE_SIZE) break;
    }

    return serializeContactsCsv(contacts);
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
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const suppression = await transaction.suppression.findUnique({
            where: { organizationId_email: { organizationId, email: normalizedEmail } },
            select: { id: true, reason: true },
        });
        return transaction.contact.create({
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
                ...contactConsentFields(input, undefined, { suppressionReason: suppression?.reason }),
            },
            select: CONTACT_FIELDS,
        });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), "A contact with this email already exists in the organization.");
}

export async function updateContact(
    organizationId: string,
    contactId: string,
    input: ContactUpdateInput,
) {
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const existingRows = await transaction.$queryRaw<Array<{
            id: string;
            email: string;
            status: string;
            name: string | null;
            firstName: string | null;
            lastName: string | null;
            marketingConsentAt: Date | null;
        }>>`
            SELECT "id", "email", "status", "name", "firstName", "lastName", "marketingConsentAt"
            FROM "contact"
            WHERE "id" = ${contactId} AND "organizationId" = ${organizationId}
            FOR UPDATE
        `;
        const existing = existingRows[0];
        if (!existing) throw appError(status.NOT_FOUND, "Contact not found.");
        const email = input.email?.toLowerCase();
        const addressChanged = email !== undefined && email !== existing.email;
        const suppression = await transaction.suppression.findUnique({
            where: { organizationId_email: { organizationId, email: email ?? existing.email } },
            select: { id: true, reason: true },
        });
        const consent = contactConsentFields(input, existing.marketingConsentAt, {
            suppressionReason: suppression?.reason,
            existingStatus: existing.status,
            addressChanged,
        });
        if (addressChanged) {
            await revokeActiveContactEmailVerificationChallenges(
                contactId,
                new Date(),
                (command) => transaction.contactEmailVerification.updateMany(command),
            );
        }
        const firstName = input.firstName ?? (input.name === undefined ? existing.firstName : splitContactName(input.name).firstName);
        const lastName = input.lastName ?? (input.name === undefined ? existing.lastName : splitContactName(input.name).lastName);
        const name = input.name ?? (
            input.firstName !== undefined || input.lastName !== undefined
                ? [firstName, lastName].filter(Boolean).join(" ") || null
                : undefined
        );
        return transaction.contact.update({
            where: { id: contactId, organizationId },
            data: {
                ...(email === undefined ? {} : { email }),
                ...(input.name === undefined ? {} : { name: input.name }),
                ...(input.firstName === undefined && input.name === undefined ? {} : { firstName }),
                ...(input.lastName === undefined && input.name === undefined ? {} : { lastName }),
                ...(name === undefined ? {} : { name }),
                ...(input.company === undefined ? {} : { company: input.company }),
                ...(input.jobTitle === undefined ? {} : { jobTitle: input.jobTitle }),
                ...(suppression ? { status: "SUPPRESSED" as const } : {}),
                ...(addressChanged ? { emailVerifiedAt: null } : {}),
                ...consent,
            },
            select: CONTACT_FIELDS,
        });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), "A contact with this email already exists in the organization.");
}

export async function archiveContact(organizationId: string, contactId: string): Promise<void> {
    const now = new Date();
    const result = await databaseOperation(() => prisma.$transaction(async (transaction) => {
        const archived = await transaction.contact.updateMany({
            where: { id: contactId, organizationId },
            data: { status: "ARCHIVED", marketingConsentAt: null, consentSource: null },
        });
        if (archived.count > 0) {
            await revokeActiveContactEmailVerificationChallenges(
                contactId,
                now,
                (command) => transaction.contactEmailVerification.updateMany(command),
            );
        }
        return archived;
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
    suppressionReason?: string,
) {
    if (suppressionReason === "UNSUBSCRIBE") {
        return { marketingConsentAt: null, consentSource: null };
    }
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
    const importedAt = new Date();
    const result = await databaseOperation(() => prisma.$transaction(async (transaction) => {
        const existing = await transaction.contact.findMany({
            where: {
                organizationId,
                email: { in: parsed.contacts.map((contact) => contact.email) },
            },
            select: { id: true, email: true, status: true },
        });
        const existingByEmail = new Map(existing.map((contact) => [contact.email, contact]));
        const suppressedAddresses = new Map((await transaction.suppression.findMany({
            where: { organizationId, email: { in: parsed.contacts.map((contact) => contact.email) } },
            select: { email: true, reason: true },
        })).map((suppression) => [suppression.email, suppression.reason]));
        const created = await transaction.contact.createMany({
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
                ...contactImportConsentFields(
                    contact.marketingConsent,
                    contact.consentSource,
                    importedAt,
                    suppressedAddresses.get(contact.email),
                ),
            })),
            skipDuplicates: true,
        });
        return {
            created,
            existingByEmail,
            suppressedAddresses,
        };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    const alreadyExisting = [...result.existingByEmail.values()];
    const skippedUnsubscribed = alreadyExisting
        .filter((contact) => contact.status === "UNSUBSCRIBED")
        .map((contact) => contact.email);
    const skippedSuppressed = [
        ...new Set([
            ...[...result.suppressedAddresses.keys()],
            ...alreadyExisting.filter((contact) => contact.status === "SUPPRESSED").map((contact) => contact.email),
        ]),
    ];
    const createdIds = await databaseOperation(() => prisma.contact.findMany({
        where: {
            organizationId,
            email: { in: parsed.contacts.map((contact) => contact.email) },
        },
        select: { id: true, email: true },
    })).then((contacts) => contacts
        .filter((contact) =>
            !result.existingByEmail.has(contact.email) &&
            !result.suppressedAddresses.has(contact.email),
        )
        .map((contact) => ({ id: contact.id, email: contact.email })));
    return {
        created: result.created.count,
        createdIds,
        existingIds: alreadyExisting
            .filter((contact) => contact.status === "ACTIVE")
            .map((contact) => ({ id: contact.id, email: contact.email })),
        alreadyExisting: alreadyExisting.map((contact) => contact.email),
        skippedUnsubscribed,
        skippedSuppressed,
        duplicates: parsed.duplicates + parsed.contacts.length - result.created.count,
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
        where: { id: listId, organizationId },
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
        allowedSchemes: ["http", "https", "mailto", "tel"],
        allowedSchemesByTag: {
            a: ["http", "https", "mailto", "tel"],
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
    unsubscribeUrl?: string | null;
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
        unsubscribeUrl: variables.unsubscribeUrl?.trim() ?? "",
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
    const templateVariables = { ...variables, unsubscribeUrl };
    const bodyHtml = renderMarketingTemplate(
        sanitizeMarketingTemplateHtml(template.bodyHtml),
        templateVariables,
        true,
    );
    const bodyText = template.bodyText
        ? renderMarketingTemplate(template.bodyText, templateVariables)
        : renderMarketingHtmlAsText(bodyHtml);
    const subject = renderMarketingTemplate(subjectLine ?? template.subject, templateVariables)
        .replace(/[\r\n]/g, " ");
    const html = options.test
        ? `${bodyHtml}${renderMarketingTemplate(
            '<hr><p>This is a test email. <a href="{{unsubscribeUrl}}">Test unsubscribe link (inactive)</a></p>',
            templateVariables,
            true,
        )}`
        : `${bodyHtml}${renderMarketingTemplate(
            '<hr><p>You received this email because you consented to marketing messages. <a href="{{unsubscribeUrl}}">Unsubscribe</a></p>',
            templateVariables,
            true,
        )}`;
    const text = options.test
        ? `${bodyText}\n\n${renderMarketingTemplate(
            "This is a test email. The unsubscribe link is inactive: {{unsubscribeUrl}}",
            templateVariables,
        )}`
        : `${bodyText}\n\n${renderMarketingTemplate("Unsubscribe: {{unsubscribeUrl}}", templateVariables)}`;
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
        where: { id: templateId, organizationId },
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
            ? transaction.mailbox.findFirst({
                where: { id: input.mailboxId, organizationId },
                select: { id: true, connectionConfig: true },
            })
            : null,
        transaction.contactList.findMany({ where: { id: { in: input.listIds }, organizationId }, select: { id: true } }),
    ])));
    if (input.templateId && !template) throw appError(status.NOT_FOUND, "Email template not found in this organization.");
    if (input.mailboxId && !mailbox) throw appError(status.NOT_FOUND, "Mailbox not found in this organization.");
    if (mailbox) {
        let connectionConfig: ReturnType<typeof validateMailboxConnectionConfig>;
        try {
            connectionConfig = validateMailboxConnectionConfig(mailbox.connectionConfig);
        } catch {
            throw appError(status.CONFLICT, "Campaign sender mailbox configuration is invalid.");
        }
        if (!connectionConfig.smtp) {
            throw appError(status.CONFLICT, "Campaign sender mailbox needs SMTP configuration.");
        }
    }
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
                    where: { emailTemplateId: campaign.emailTemplateId, organizationId },
                });
                canUpdateTemplate = references === 1 && (templateId === undefined || templateId === campaign.emailTemplateId);
            }
            if (canUpdateTemplate && campaign.emailTemplateId) {
                await transaction.emailTemplate.update({
                    where: { id: campaign.emailTemplateId, organizationId },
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
            where: { id: campaignId, organizationId },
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
            where: { campaignId: { in: campaignIds }, campaign: { organizationId } },
            _count: { _all: true },
        }))
        : [];
    const counts = campaignDeliveryCountsByCampaign(grouped.map((row) => ({
        campaignId: row.campaignId,
        status: row.status,
        count: row._count._all,
    })));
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
        where: { campaignId, campaign: { organizationId } },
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

interface CampaignPerformanceRawRow {
    id: string;
    name: string;
    status: string;
    createdAt: Date;
    sender: string | null;
    recipients: bigint;
    accepted: bigint;
    bounced: bigint;
    failed: bigint;
}

function campaignRangeBounds(input: Pick<CampaignAnalyticsInput, "from" | "to">) {
    const start = new Date(`${input.from}T00:00:00.000Z`);
    const endExclusive = new Date(`${input.to}T00:00:00.000Z`);
    endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
    return { start, endExclusive };
}

function campaignPerformanceWhere(
    organizationId: string,
    input: Pick<CampaignPerformanceInput, "from" | "to" | "status">,
) {
    const { start, endExclusive } = campaignRangeBounds(input);
    return {
        organizationId,
        createdAt: { gte: start, lt: endExclusive },
        ...(input.status ? { status: CampaignStatus[input.status] } : {}),
    };
}

function mapCampaignPerformanceRow(row: CampaignPerformanceRawRow) {
    return {
        id: row.id,
        name: row.name,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        sender: row.sender,
        recipients: Number(row.recipients),
        accepted: Number(row.accepted),
        bounced: Number(row.bounced),
        failed: Number(row.failed),
    };
}

async function queryCampaignPerformance(
    organizationId: string,
    input: CampaignPerformanceInput,
) {
    const { start, endExclusive } = campaignRangeBounds(input);
    const where = campaignPerformanceWhere(organizationId, input);
    const sortColumns = {
        name: Prisma.raw('p."name"'),
        status: Prisma.raw('p."status"'),
        createdAt: Prisma.raw('p."createdAt"'),
        recipients: Prisma.raw('p."recipients"'),
        accepted: Prisma.raw('p."accepted"'),
        bounced: Prisma.raw('p."bounced"'),
        failed: Prisma.raw('p."failed"'),
    };
    const orderDirection = Prisma.raw(input.sortOrder === "asc" ? "ASC" : "DESC");
    const offset = (input.page - 1) * input.limit;
    const statusCondition = input.status
        ? Prisma.sql`AND c."status" = ${input.status}::"CampaignStatus"`
        : Prisma.empty;
    const [rows, total] = await Promise.all([
        databaseOperation(() => prisma.$queryRaw<CampaignPerformanceRawRow[]>(Prisma.sql`
            WITH performance AS (
                SELECT
                    c."id",
                    c."name",
                    c."status",
                    c."createdAt",
                    m."email" AS "sender",
                    COUNT(r."id") AS "recipients",
                    COUNT(r."id") FILTER (WHERE r."sentAt" IS NOT NULL) AS "accepted",
                    COUNT(r."id") FILTER (WHERE r."status" = 'BOUNCED') AS "bounced",
                    COUNT(r."id") FILTER (WHERE r."status" = 'FAILED') AS "failed"
                FROM "campaign" c
                LEFT JOIN "campaign_recipient" r ON r."campaignId" = c."id"
                LEFT JOIN "mailbox" m ON m."id" = c."mailboxId"
                WHERE c."organizationId" = ${organizationId}
                  AND c."createdAt" >= ${start}
                  AND c."createdAt" < ${endExclusive}
                  ${statusCondition}
                GROUP BY c."id", m."email"
            )
            SELECT *
            FROM performance p
            ORDER BY ${sortColumns[input.sortBy]} ${orderDirection}, p."id" ASC
            LIMIT ${input.limit} OFFSET ${offset}
        `)),
        databaseOperation(() => prisma.campaign.count({ where })),
    ]);

    return {
        items: rows.map(mapCampaignPerformanceRow),
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
    };
}

export async function getCampaignAnalytics(
    organizationId: string,
    input: CampaignAnalyticsInput,
) {
    await requireOrganization(organizationId);
    const { start, endExclusive } = campaignRangeBounds(input);
    const campaignWhere = {
        organizationId,
        createdAt: { gte: start, lt: endExclusive },
    };
    const recipientWhere = { campaign: { is: campaignWhere } };
    const likelyDeliveredCutoff = new Date(
        Date.now() - envVars.MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES * 60_000,
    );
    const [campaignGroups, recipientGroups, deliveryStatusGroups, likelyDeliveryRows, deliveryEvidenceRows, trackingRows, unsubscribeCount, acceptedSubmissions, retryAttempts, activityRows] = await Promise.all([
        databaseOperation(() => prisma.campaign.groupBy({
            by: ["status"],
            where: campaignWhere,
            _count: { _all: true },
        })),
        databaseOperation(() => prisma.campaignRecipient.groupBy({
            by: ["status"],
            where: recipientWhere,
            _count: { _all: true },
        })),
        databaseOperation(() => prisma.campaignRecipient.groupBy({
            by: ["deliveryStatus"],
            where: recipientWhere,
            _count: { _all: true },
        })),
        databaseOperation(() => campaignDeliveryCapabilities.bounceClassification
            ? prisma.$queryRaw<Array<{ likelyDelivered: bigint; pending: bigint }>>(Prisma.sql`
                SELECT
                    COUNT(*) FILTER (
                        WHERE recipient."sentAt" <= ${likelyDeliveredCutoff}
                    )::bigint AS "likelyDelivered",
                    COUNT(*) FILTER (
                        WHERE recipient."sentAt" > ${likelyDeliveredCutoff}
                    )::bigint AS "pending"
                FROM "campaign_recipient" AS recipient
                INNER JOIN "campaign" AS campaign
                    ON campaign."id" = recipient."campaignId"
                WHERE campaign."organizationId" = ${organizationId}
                    AND campaign."createdAt" >= ${start}
                    AND campaign."createdAt" < ${endExclusive}
                    ${input.status ? Prisma.sql`AND campaign."status" = ${input.status}` : Prisma.empty}
                    AND recipient."deliveryStatus" = 'SMTP_ACCEPTED'
                    AND recipient."sentAt" IS NOT NULL
                    AND recipient."status" NOT IN ('FAILED', 'BOUNCED')
                    AND NOT EXISTS (
                        SELECT 1
                        FROM "campaign_delivery_event" AS delivery_event
                        WHERE delivery_event."organizationId" = campaign."organizationId"
                            AND delivery_event."campaignId" = campaign."id"
                            AND delivery_event."recipientId" = recipient."id"
                            AND (
                                delivery_event."type" = 'FAILED'
                                OR (delivery_event."type" = 'BOUNCED' AND delivery_event."sourceVerified" = true)
                            )
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM "campaign_tracking_event" AS tracking_event
                        WHERE tracking_event."organizationId" = campaign."organizationId"
                            AND tracking_event."campaignId" = campaign."id"
                            AND tracking_event."recipientId" = recipient."id"
                            AND tracking_event."type" IN ('OPEN', 'CLICK')
                            AND tracking_event."isSuspectedBot" = false
                    )
            `)
            : Promise.resolve([{ likelyDelivered: 0n, pending: 0n }])),
        databaseOperation(() => prisma.$queryRaw<Array<{ sentTotal: bigint; reached: bigint }>>(
            campaignDeliveryEvidenceCountsQuery({
                organizationId,
                createdAt: { start, endExclusive },
                campaignStatus: input.status,
            }),
        )),
        databaseOperation(() => prisma.$queryRaw<CampaignTrackingAnalyticsRow[]>(
            campaignTrackingAnalyticsQuery(
                {
                    organizationId,
                    createdAt: { start, endExclusive },
                    campaignStatus: input.status,
                },
                campaignDeliveryCapabilities.bounceClassification,
            ),
        )),
        databaseOperation(() => prisma.unsubscribeToken.count({
            where: {
                organizationId,
                usedAt: { not: null },
                campaignRecipient: {
                    campaign: {
                        is: {
                            organizationId,
                            createdAt: { gte: start, lt: endExclusive },
                            ...(input.status ? { status: input.status } : {}),
                        },
                    },
                },
            },
        })),
        databaseOperation(() => prisma.campaignRecipient.count({
            where: { ...recipientWhere, sentAt: { not: null } },
        })),
        databaseOperation(() => prisma.campaignDeliveryAttempt.count({
            where: {
                campaign: { is: campaignWhere },
                attemptNumber: { gt: 1 },
                createdAt: { gte: start, lt: endExclusive },
            },
        })),
        databaseOperation(() => prisma.$queryRaw<Array<{
            date: string;
            accepted: bigint;
            failed: bigint;
        }>>(Prisma.sql`
            WITH campaign_scope AS (
                SELECT c."id"
                FROM "campaign" c
                WHERE c."organizationId" = ${organizationId}
                  AND c."createdAt" >= ${start}
                  AND c."createdAt" < ${endExclusive}
            ),
            latest_attempt AS (
                SELECT DISTINCT ON (a."recipientId")
                    a."recipientId",
                    a."status",
                    a."createdAt"
                FROM "campaign_delivery_attempt" a
                INNER JOIN "campaign_recipient" r ON r."id" = a."recipientId"
                INNER JOIN campaign_scope c ON c."id" = r."campaignId"
                ORDER BY a."recipientId", a."attemptNumber" DESC, a."createdAt" DESC, a."id" DESC
            ),
            accepted_activity AS (
                SELECT
                    to_char((r."sentAt" AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS "date",
                    COUNT(*) AS "accepted",
                    0::bigint AS "failed"
                FROM "campaign_recipient" r
                INNER JOIN campaign_scope c ON c."id" = r."campaignId"
                WHERE r."sentAt" >= ${start}
                  AND r."sentAt" < ${endExclusive}
                GROUP BY 1
            ),
            failed_activity AS (
                SELECT
                    to_char((a."createdAt" AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS "date",
                    0::bigint AS "accepted",
                    COUNT(*) AS "failed"
                FROM latest_attempt a
                INNER JOIN "campaign_recipient" r ON r."id" = a."recipientId"
                WHERE a."createdAt" >= ${start}
                  AND a."createdAt" < ${endExclusive}
                  AND a."status" = 'FAILED'
                  AND r."status" = 'FAILED'
                GROUP BY 1
            )
            SELECT "date", SUM("accepted") AS "accepted", SUM("failed") AS "failed"
            FROM (
                SELECT * FROM accepted_activity
                UNION ALL
                SELECT * FROM failed_activity
            ) activity
            GROUP BY "date"
            ORDER BY "date"
        `)),
    ]);
    const campaignStatusCounts = Object.fromEntries(
        campaignGroups.map(({ status, _count }) => [status, _count._all]),
    );
    const recipientStatusCounts = Object.fromEntries(
        recipientGroups.map(({ status, _count }) => [status, _count._all]),
    );
    const deliveryStatusCounts = campaignDeliveryStatusCounts(
        deliveryStatusGroups.map(({ deliveryStatus, _count }) => ({
            status: deliveryStatus,
            count: _count._all,
        })),
    );
    const likelyDeliveryCounts = likelyDeliveryRows[0] ?? { likelyDelivered: 0n, pending: 0n };
    const deliveryEvidence = deliveryEvidenceRows[0] ?? { sentTotal: 0n, reached: 0n };
    const tracking = {
        ...summarizeCampaignTrackingAnalytics(trackingRows),
        unsubscribes: unsubscribeCount,
    };
    const metrics = campaignAnalyticsCounts(
        campaignStatusCounts,
        recipientStatusCounts,
        acceptedSubmissions,
        retryAttempts,
    );
    const dailyActivity = buildCampaignDailyActivity(
        start,
        endExclusive,
        activityRows.map(({ date, accepted, failed }) => ({
            date,
            accepted: Number(accepted),
            failed: Number(failed),
        })),
    );
    const [{ items: comparison }, performancePage] = await Promise.all([
        queryCampaignPerformance(organizationId, {
            ...input,
            status: undefined,
            page: 1,
            limit: 5,
            sortBy: "accepted",
            sortOrder: "desc",
        }),
        queryCampaignPerformance(organizationId, input),
    ]);

    return {
        from: input.from,
        to: input.to,
        metrics,
        campaignStatusCounts,
        recipientStatusCounts,
        deliveryStatusCounts,
        sentTotal: Number(deliveryEvidence.sentTotal),
        reached: Number(deliveryEvidence.reached),
        likelyDeliveryCounts: {
            likelyDelivered: Number(likelyDeliveryCounts.likelyDelivered),
            pending: Number(likelyDeliveryCounts.pending),
        },
        likelyDeliveredAfterMinutes: envVars.MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES,
        tracking,
        deliveryStatusBreakdown: campaignDeliveryStatusBreakdown(deliveryStatusCounts),
        dailyActivity,
        comparison,
        performancePage,
        capabilities: {
            ...campaignDeliveryCapabilities,
            websiteAttribution: false,
        },
    };
}

interface PlatformOverviewWorkspaceRow {
    name: string;
    sent: bigint;
}

interface PlatformAdminDeliveryRow {
    organizationId: string;
    organizationName: string;
    date: string;
    sent: bigint;
    delivered: bigint;
    likelyDelivered: bigint;
    waiting: bigint;
    bounced: bigint;
    failed: bigint;
}

interface PlatformAdminDeliveryScope {
    start: Date;
    endExclusive: Date;
    organizationId?: string;
}

interface PlatformCreationRow {
    date: string;
    count: bigint;
}

async function getPlatformAdminDeliveryRows(
    scope: PlatformAdminDeliveryScope,
): Promise<PlatformAdminDeliveryRow[]> {
    const organizationFilter = scope.organizationId
        ? Prisma.sql`AND campaign."organizationId" = ${scope.organizationId}`
        : Prisma.empty;
    const likelyDeliveredCutoff = new Date(
        scope.endExclusive.getTime() - envVars.MAILHUB_LIKELY_DELIVERED_AFTER_MINUTES * 60_000,
    );

    return databaseOperation(() => prisma.$queryRaw<PlatformAdminDeliveryRow[]>(Prisma.sql`
        WITH recipient_evidence AS (
            SELECT
                recipient."id",
                recipient."status",
                recipient."deliveryStatus",
                recipient."sentAt",
                campaign."organizationId",
                organization."name" AS "organizationName",
                EXISTS (
                    SELECT 1
                    FROM "campaign_tracking_event" AS tracking_event
                    WHERE tracking_event."organizationId" = campaign."organizationId"
                        AND tracking_event."campaignId" = campaign."id"
                        AND tracking_event."recipientId" = recipient."id"
                        AND tracking_event."type" IN ('OPEN', 'CLICK')
                        AND tracking_event."isSuspectedBot" = false
                ) AS "hasConfirmedSignal",
                EXISTS (
                    SELECT 1
                    FROM "campaign_delivery_event" AS delivery_event
                    WHERE delivery_event."organizationId" = campaign."organizationId"
                        AND delivery_event."campaignId" = campaign."id"
                        AND delivery_event."recipientId" = recipient."id"
                        AND delivery_event."type" = 'BOUNCED'
                        AND delivery_event."sourceVerified" = true
                ) AS "hasVerifiedBounce",
                EXISTS (
                    SELECT 1
                    FROM "campaign_delivery_event" AS delivery_event
                    WHERE delivery_event."organizationId" = campaign."organizationId"
                        AND delivery_event."campaignId" = campaign."id"
                        AND delivery_event."recipientId" = recipient."id"
                        AND delivery_event."type" = 'FAILED'
                ) AS "hasFailure"
            FROM "campaign_recipient" AS recipient
            INNER JOIN "campaign" AS campaign
                ON campaign."id" = recipient."campaignId"
            INNER JOIN "organization" AS organization
                ON organization."id" = campaign."organizationId"
            WHERE organization."isDeleted" = false
                AND recipient."sentAt" >= ${scope.start}
                AND recipient."sentAt" < ${scope.endExclusive}
                ${organizationFilter}
        ),
        recipient_buckets AS (
            SELECT
                *,
                CASE
                    WHEN "hasVerifiedBounce" THEN 'bounced'
                    WHEN "hasConfirmedSignal" THEN 'delivered'
                    WHEN "hasFailure"
                        OR "status" IN ('FAILED', 'BOUNCED')
                        OR "deliveryStatus" IN ('FAILED', 'BOUNCED')
                        THEN 'failed'
                    WHEN "deliveryStatus" = 'SMTP_ACCEPTED'
                        AND "sentAt" <= ${likelyDeliveredCutoff}
                        AND NOT "hasConfirmedSignal"
                        AND NOT "hasVerifiedBounce"
                        AND NOT "hasFailure"
                        THEN 'likelyDelivered'
                    ELSE 'waiting'
                END AS "bucket"
            FROM recipient_evidence
        )
        SELECT
            "organizationId",
            "organizationName",
            to_char(date_trunc('day', "sentAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "date",
            COUNT(*)::bigint AS "sent",
            COUNT(*) FILTER (WHERE "bucket" = 'delivered')::bigint AS "delivered",
            COUNT(*) FILTER (WHERE "bucket" = 'likelyDelivered')::bigint AS "likelyDelivered",
            COUNT(*) FILTER (WHERE "bucket" = 'waiting')::bigint AS "waiting",
            COUNT(*) FILTER (WHERE "bucket" = 'bounced')::bigint AS "bounced",
            COUNT(*) FILTER (WHERE "bucket" = 'failed')::bigint AS "failed"
        FROM recipient_buckets
        GROUP BY "organizationId", "organizationName", "date"
        ORDER BY "date" ASC, "organizationName" ASC
    `));
}

function sumPlatformAdminDeliveryRows(rows: PlatformAdminDeliveryRow[]) {
    return rows.reduce(
        (total, row) => ({
            sent: total.sent + Number(row.sent),
            delivered: total.delivered + Number(row.delivered),
            likelyDelivered: total.likelyDelivered + Number(row.likelyDelivered),
            waiting: total.waiting + Number(row.waiting),
            bounced: total.bounced + Number(row.bounced),
            failed: total.failed + Number(row.failed),
        }),
        { sent: 0, delivered: 0, likelyDelivered: 0, waiting: 0, bounced: 0, failed: 0 },
    );
}

function buildPlatformAdminDailySeries(
    rows: PlatformAdminDeliveryRow[],
    start: Date,
    days: number,
) {
    const byDate = new Map<string, { sent: number; delivered: number }>();
    for (const row of rows) {
        const point = byDate.get(row.date) ?? { sent: 0, delivered: 0 };
        point.sent += Number(row.sent);
        point.delivered += Number(row.delivered);
        byDate.set(row.date, point);
    }

    return Array.from({ length: days }, (_, index) => {
        const date = new Date(start);
        date.setUTCDate(date.getUTCDate() + index);
        const key = date.toISOString().slice(0, 10);
        return { date: key, ...(byDate.get(key) ?? { sent: 0, delivered: 0 }) };
    });
}

export function buildPlatformCreationDailySeries(
    rows: Array<{ date: string; count: bigint | number }>,
    start: Date,
    days: number,
) {
    const byDate = new Map<string, number>();
    for (const row of rows) {
        byDate.set(row.date, (byDate.get(row.date) ?? 0) + Number(row.count));
    }

    return Array.from({ length: days }, (_, index) => {
        const date = new Date(start);
        date.setUTCDate(date.getUTCDate() + index);
        const key = date.toISOString().slice(0, 10);
        return { date: key, count: byDate.get(key) ?? 0 };
    });
}

function getPlatformAdminTopWorkspaces(rows: PlatformAdminDeliveryRow[]) {
    const workspaces = new Map<string, { id: string; name: string; sent: number }>();
    for (const row of rows) {
        const workspace = workspaces.get(row.organizationId) ?? {
            id: row.organizationId,
            name: row.organizationName,
            sent: 0,
        };
        workspace.sent += Number(row.sent);
        workspaces.set(row.organizationId, workspace);
    }
    return [...workspaces.values()]
        .sort((left, right) => right.sent - left.sent || left.name.localeCompare(right.name))
        .slice(0, 5);
}

export async function getPlatformOverview(days: 7 | 30 = 7) {
    const now = new Date();
    const last7DaysStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const last30DaysStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const getPeriod = async (start: Date) => {
        const [deliveryRows, trackingRows] = await Promise.all([
            getPlatformAdminDeliveryRows({ start, endExclusive: now }),
            databaseOperation(() => prisma.$queryRaw<CampaignTrackingAnalyticsRow[]>(
                campaignTrackingAnalyticsQuery({
                    occurredAt: { start, endExclusive: now },
                    activeOrganizationsOnly: true,
                }, false),
            )),
        ]);
        const delivery = sumPlatformAdminDeliveryRows(deliveryRows);
        const tracking = summarizeCampaignTrackingAnalytics(trackingRows);

        return {
            sent: delivery.sent,
            clicks: Math.max(tracking.clicks.total - tracking.clicks.suspectedBot, 0),
            ...(campaignDeliveryCapabilities.bounceClassification
                ? {
                    delivered: delivery.delivered,
                    likelyDelivered: delivery.likelyDelivered,
                    bounced: delivery.bounced,
                }
                : {}),
        };
    };

    const selectedPeriodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    selectedPeriodStart.setUTCDate(selectedPeriodStart.getUTCDate() - days + 1);
    const [
        last7Days,
        last30Days,
        workspaceRows,
        selectedDeliveryRows,
        userRoleRows,
        totalUsers,
        totalWorkspaces,
        activeUsers,
        userCreationRows,
        workspaceCreationRows,
    ] = await Promise.all([
        getPeriod(last7DaysStart),
        getPeriod(last30DaysStart),
        databaseOperation(() => prisma.$queryRaw<PlatformOverviewWorkspaceRow[]>(Prisma.sql`
            SELECT organization."name", COUNT(*)::bigint AS "sent"
            FROM "campaign_recipient" AS recipient
            INNER JOIN "campaign" AS campaign
                ON campaign."id" = recipient."campaignId"
            INNER JOIN "organization" AS organization
                ON organization."id" = campaign."organizationId"
            WHERE organization."isDeleted" = false
                AND recipient."sentAt" >= ${last30DaysStart}
                AND recipient."sentAt" < ${now}
            GROUP BY organization."id", organization."name"
            ORDER BY "sent" DESC, organization."name" ASC
            LIMIT 5
        `)),
        getPlatformAdminDeliveryRows({ start: selectedPeriodStart, endExclusive: now }),
        prisma.user.groupBy({
            by: ["accountType", "platformRole"],
            where: { isDeleted: false },
            _count: { _all: true },
        }),
        prisma.user.count({ where: { isDeleted: false } }),
        prisma.organization.count({ where: { isDeleted: false } }),
        prisma.user.count({ where: { isDeleted: false, status: "ACTIVE" } }),
        databaseOperation(() => prisma.$queryRaw<PlatformCreationRow[]>(Prisma.sql`
            SELECT
                to_char(date_trunc('day', "createdAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "date",
                COUNT(*)::bigint AS "count"
            FROM "user"
            WHERE "isDeleted" = false
                AND "createdAt" >= ${selectedPeriodStart}
                AND "createdAt" < ${now}
            GROUP BY 1
            ORDER BY 1 ASC
        `)),
        databaseOperation(() => prisma.$queryRaw<PlatformCreationRow[]>(Prisma.sql`
            SELECT
                to_char(date_trunc('day', "createdAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "date",
                COUNT(*)::bigint AS "count"
            FROM "organization"
            WHERE "isDeleted" = false
                AND "createdAt" >= ${selectedPeriodStart}
                AND "createdAt" < ${now}
            GROUP BY 1
            ORDER BY 1 ASC
        `)),
    ]);
    const selectedSummary = sumPlatformAdminDeliveryRows(selectedDeliveryRows);
    const userRoles = new Map<string, number>();
    for (const row of userRoleRows) {
        const role = row.platformRole ?? (row.accountType === "CUSTOMER" ? "CUSTOMER" : "STAFF");
        userRoles.set(role, (userRoles.get(role) ?? 0) + row._count._all);
    }

    return {
        periods: { last7Days, last30Days },
        topWorkspaces: workspaceRows.map(({ name, sent }) => ({
            name,
            sent: Number(sent),
        })),
        admin: {
            days,
            counts: { users: totalUsers, activeUsers, workspaces: totalWorkspaces },
            bouncePollingEnabled: campaignDeliveryCapabilities.bounceClassification,
            growth: {
                users: buildPlatformCreationDailySeries(userCreationRows, selectedPeriodStart, days),
                workspaces: buildPlatformCreationDailySeries(workspaceCreationRows, selectedPeriodStart, days),
            },
            delivery: {
                ...selectedSummary,
                bounceRate: selectedSummary.sent === 0
                    ? 0
                    : Math.round((selectedSummary.bounced / selectedSummary.sent) * 10_000) / 100,
            },
            daily: buildPlatformAdminDailySeries(selectedDeliveryRows, selectedPeriodStart, days),
            topWorkspaces: getPlatformAdminTopWorkspaces(selectedDeliveryRows),
            userRoles: [...userRoles.entries()].map(([role, count]) => ({ role, count })),
        },
    };
}

function platformWorkspaceSendLimits(
    settings: { dailySendLimit: number | null; ratePerMinute: number | null } | null,
    isCustomerWorkspace: boolean,
) {
    return resolveCampaignSendLimits(settings, isCustomerWorkspace, {
        customerDailySendLimit: envVars.MAILHUB_DEFAULT_DAILY_SEND_LIMIT,
        customerRatePerMinute: envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
        staffRatePerMinute: envVars.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? 60,
    });
}

export async function getPlatformWorkspaces() {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [organizations, memberCounts, ownerRows, customerRows, monthlyRows] = await Promise.all([
        prisma.organization.findMany({
            where: { isDeleted: false },
            select: {
                id: true,
                name: true,
                createdAt: true,
                mailHubSettings: { select: { dailySendLimit: true, ratePerMinute: true } },
                subscription: {
                    select: {
                        status: true,
                        plan: {
                            select: {
                                id: true,
                                name: true,
                                code: true,
                            },
                        },
                    },
                },
            },
            orderBy: { name: "asc" },
        }),
        prisma.membership.groupBy({
            by: ["organizationId"],
            where: { removedAt: null },
            _count: { _all: true },
        }),
        prisma.membership.findMany({
            where: { removedAt: null, role: "OWNER" },
            select: { organizationId: true, user: { select: { name: true } } },
            orderBy: { createdAt: "asc" },
        }),
        prisma.membership.findMany({
            where: { removedAt: null, user: { accountType: "CUSTOMER" } },
            select: { organizationId: true },
        }),
        getPlatformAdminDeliveryRows({ start: monthStart, endExclusive: now }),
    ]);
    const memberCountByWorkspace = new Map(memberCounts.map((row) => [row.organizationId, row._count._all]));
    const ownerByWorkspace = new Map<string, string>();
    for (const row of ownerRows) {
        if (!ownerByWorkspace.has(row.organizationId)) ownerByWorkspace.set(row.organizationId, row.user.name);
    }
    const customerWorkspaceIds = new Set(customerRows.map((row) => row.organizationId));
    const monthlySentByWorkspace = new Map<string, number>();
    for (const row of monthlyRows) {
        monthlySentByWorkspace.set(
            row.organizationId,
            (monthlySentByWorkspace.get(row.organizationId) ?? 0) + Number(row.sent),
        );
    }

    return organizations.map((organization) => ({
        id: organization.id,
        name: organization.name,
        createdAt: organization.createdAt.toISOString(),
        ownerName: ownerByWorkspace.get(organization.id) ?? "—",
        memberCount: memberCountByWorkspace.get(organization.id) ?? 0,
        sentThisMonth: monthlySentByWorkspace.get(organization.id) ?? 0,
        subscriptionStatus: organization.subscription?.status ?? null,
        planName: organization.subscription?.plan.name ?? null,
        planCode: organization.subscription?.plan.code ?? null,
        ...platformWorkspaceSendLimits(
            organization.mailHubSettings,
            customerWorkspaceIds.has(organization.id),
        ),
    }));
}

export async function getPlatformWorkspaceDetail(organizationId: string) {
    const workspaces = await getPlatformWorkspaces();
    const workspace = workspaces.find((item) => item.id === organizationId);
    if (!workspace) throw appError(status.NOT_FOUND, "Workspace not found.");

    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    start.setUTCDate(start.getUTCDate() - 6);
    const rows = await getPlatformAdminDeliveryRows({
        start,
        endExclusive: now,
        organizationId,
    });
    return {
        ...workspace,
        daily: buildPlatformAdminDailySeries(rows, start, 7),
    };
}

export async function getPlatformDeliverability() {
    const now = new Date();
    const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const [organizations, rows] = await Promise.all([
        prisma.organization.findMany({
            where: { isDeleted: false },
            select: { id: true, name: true },
            orderBy: { name: "asc" },
        }),
        getPlatformAdminDeliveryRows({ start, endExclusive: now }),
    ]);
    const totalsByWorkspace = new Map<string, { sent: number; bounced: number }>();
    for (const row of rows) {
        const total = totalsByWorkspace.get(row.organizationId) ?? { sent: 0, bounced: 0 };
        total.sent += Number(row.sent);
        total.bounced += Number(row.bounced);
        totalsByWorkspace.set(row.organizationId, total);
    }
    return organizations.map((organization) => {
        const totals = totalsByWorkspace.get(organization.id) ?? { sent: 0, bounced: 0 };
        return {
            id: organization.id,
            name: organization.name,
            sent: totals.sent,
            bounced: totals.bounced,
            bounceRate: totals.sent === 0
                ? 0
                : Math.round((totals.bounced / totals.sent) * 10_000) / 100,
        };
    }).sort((left, right) => right.bounceRate - left.bounceRate || left.name.localeCompare(right.name));
}

export async function getDashboardData(
    organizationId: string,
    options: { userId?: string; isCustomerWorkspace?: boolean } = {},
) {
    await requireOrganization(organizationId);
    const now = new Date();
    const { todayStart, tomorrowStart, historyStart, monthStart, nextMonthStart, timeZone } = dashboardDateWindow(now);
    const degradedMetrics = new Set<string>();
    const [eligibleContacts, suppressedContacts, unsubscribesLast30Days, campaignsThisMonth, activeCampaignState, submittedToday,
    suppressionCounts, mailboxes, failedCount, campaignsMissingSnapshots, stalledCampaigns, pendingCampaignCount,
        submittedByDay, failedByDay, settings] =
        await Promise.all([
            readDashboardMetric(["eligibleContacts"], () => countEligibleContacts(organizationId), {
                eligible: 0,
                inactive: 0,
                missingConsent: 0,
                suppressed: 0,
                invalidAddress: 0,
                duplicateListMemberships: 0,
            }, degradedMetrics),
            readDashboardMetric(["suppressedContacts"], () => prisma.suppression.count({ where: { organizationId } }), 0, degradedMetrics),
            readDashboardMetric(["suppressionSummary"], () => prisma.suppression.count({
                where: {
                    organizationId,
                    reason: "UNSUBSCRIBE",
                    createdAt: { gte: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) },
                },
            }), 0, degradedMetrics),
            readDashboardMetric(["campaignsThisMonth"], () => prisma.campaign.count({
                where: { organizationId, createdAt: { gte: monthStart, lt: nextMonthStart } },
            }), 0, degradedMetrics),
            readDashboardMetric(["sendingCampaigns", "runningCampaign", "workerStatus"], async () => {
                const queueState = await getCampaignQueueState();
                const activeOutboxIds = queueState.activeOutboxIds;
                if (activeOutboxIds.length === 0) return { campaigns: [], workerStatus: queueState.workerStatus };
                const activeOutboxes = await prisma.campaignOutbox.findMany({
                    where: { id: { in: activeOutboxIds }, campaign: { organizationId } },
                    select: {
                        id: true,
                        campaignId: true,
                        campaign: {
                            select: {
                                id: true,
                                organizationId: true,
                                status: true,
                                startedAt: true,
                                name: true,
                                mailbox: { select: { email: true } },
                                _count: { select: { recipients: true } },
                            },
                        },
                    },
                });
                return {
                    campaigns: activeWorkerCampaignsForOrganization(
                        organizationId,
                        activeOutboxIds,
                        activeOutboxes.map(({ id, campaignId }) => ({ id, campaignId })),
                        activeOutboxes.map(({ campaign }) => campaign),
                    ),
                    workerStatus: queueState.workerStatus,
                };
            }, { campaigns: [], workerStatus: "offline" as const }, degradedMetrics),
            readDashboardMetric(["submittedToday"], () => prisma.campaignRecipient.count({
                where: {
                    campaign: { organizationId },
                    sentAt: { gte: todayStart, lt: tomorrowStart },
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
                select: {
                    id: true,
                    email: true,
                    connectionStatus: true,
                    syncStatus: true,
                    lastVerifiedAt: true,
                    lastSyncAt: true,
                },
            }), [], degradedMetrics),
            readDashboardMetric(["attentionItems"], () => prisma.campaignRecipient.count({
                where: { campaign: { organizationId }, status: "FAILED" },
            }), 0, degradedMetrics),
            readDashboardMetric(["attentionItems"], () => prisma.campaign.findMany({
                where: {
                    organizationId,
                    status: { not: "DRAFT" },
                    recipients: { none: {} },
                },
                orderBy: { createdAt: "desc" },
                take: 10,
                select: { id: true, name: true, status: true },
            }), [], degradedMetrics),
            readDashboardMetric(["attentionItems"], () => prisma.campaign.findMany({
                where: {
                    organizationId,
                    updatedAt: { lte: new Date(now.getTime() - 3 * 60_000) },
                    OR: [
                        { status: "QUEUED" },
                        { status: "SCHEDULED", scheduledAt: { lte: now } },
                    ],
                },
                orderBy: { updatedAt: "asc" },
                take: 10,
                select: { id: true, name: true, status: true },
            }), [], degradedMetrics),
            readDashboardMetric(["attentionItems"], () => prisma.campaign.count({
                where: { organizationId, status: { in: ["QUEUED", "SCHEDULED"] } },
            }), 0, degradedMetrics),
            readDashboardMetric(["sendingHistory"], () => prisma.$queryRaw<Array<{ date: string; count: bigint }>>(Prisma.sql`
                SELECT to_char(
                    (r."sentAt" AT TIME ZONE 'UTC' AT TIME ZONE ${timeZone})::date,
                    'YYYY-MM-DD'
                ) AS date, COUNT(*) AS count
                FROM "campaign_recipient" r
                INNER JOIN "campaign" c ON c."id" = r."campaignId"
                WHERE c."organizationId" = ${organizationId}
                  AND r."sentAt" >= ${historyStart}
                  AND r."sentAt" < ${tomorrowStart}
                  AND r."status" IN ('SENT', 'OPENED', 'CLICKED', 'REPLIED')
                GROUP BY 1
            `), [], degradedMetrics),
            readDashboardMetric(["sendingHistory"], () => prisma.$queryRaw<Array<{ date: string; count: bigint }>>(Prisma.sql`
                WITH latest_attempt AS (
                    SELECT DISTINCT ON (a."recipientId")
                        a."recipientId", a."status", a."createdAt"
                    FROM "campaign_delivery_attempt" a
                    INNER JOIN "campaign_recipient" r ON r."id" = a."recipientId"
                    INNER JOIN "campaign" c ON c."id" = r."campaignId"
                    WHERE c."organizationId" = ${organizationId}
                    ORDER BY a."recipientId", a."attemptNumber" DESC, a."createdAt" DESC, a."id" DESC
                )
                SELECT to_char(
                    (a."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${timeZone})::date,
                    'YYYY-MM-DD'
                ) AS date, COUNT(*) AS count
                FROM latest_attempt a
                INNER JOIN "campaign_recipient" r ON r."id" = a."recipientId"
                INNER JOIN "campaign" c ON c."id" = r."campaignId"
                WHERE c."organizationId" = ${organizationId}
                  AND a."createdAt" >= ${historyStart}
                  AND a."createdAt" < ${tomorrowStart}
                  AND a."status" = 'FAILED'
                  AND r."status" = 'FAILED'
                GROUP BY 1
            `), [], degradedMetrics),
            readDashboardMetric(["providerDailyLimit"], () => prisma.mailHubSettings.findUnique({
                where: { organizationId },
                select: { dailySendLimit: true, ratePerMinute: true },
            }), null, degradedMetrics),
        ]);
    const sendingHistory = buildDailySendingHistory(
        historyStart,
        submittedByDay.map(({ date, count }) => ({ date, count: Number(count) })),
        failedByDay.map(({ date, count }) => ({ date, count: Number(count) })),
    );
    const activeCampaigns = activeCampaignState.campaigns;
    const workerStatus = degradedMetrics.has("workerStatus")
        ? "unavailable"
        : activeCampaignState.workerStatus;
    const activeCampaign = activeCampaigns[0] ?? null;
    const sendingCampaigns = activeCampaigns.length;
    const sendLimits = resolveCampaignSendLimits(
        settings,
        options.isCustomerWorkspace ?? false,
        {
            customerDailySendLimit: envVars.MAILHUB_DEFAULT_DAILY_SEND_LIMIT,
            customerRatePerMinute: envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
            staffRatePerMinute: envVars.MAILHUB_CAMPAIGN_RATE_PER_MINUTE ?? 60,
        },
    );
    const userQuotas = options.isCustomerWorkspace && options.userId
        ? await readDashboardMetric(
            ["usageQuotas"],
            () => getCustomerMailHubQuotas(organizationId, options.userId!, {
                dailySendLimit: sendLimits.dailySendLimit ?? envVars.MAILHUB_DEFAULT_DAILY_SEND_LIMIT,
                ratePerMinute: sendLimits.ratePerMinute ?? envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
            }, now),
            null,
            degradedMetrics,
        )
        : null;
    const campaignCounts = activeCampaign
        ? await readDashboardMetric(["runningCampaign"], () => prisma.campaignRecipient.groupBy({
            by: ["status"],
            where: { campaignId: activeCampaign.id, campaign: { organizationId } },
            _count: { _all: true },
        }), [], degradedMetrics)
        : [];
    const counts = campaignDashboardCounts(
        Object.fromEntries(campaignCounts.map((entry) => [entry.status, entry._count._all])),
    );
    const attentionItems = buildDashboardAttentionItems({
        failedCount,
        campaignsMissingSnapshots,
        stalledCampaigns,
        workerStatus,
        pendingCampaignCount,
        mailboxes,
        degradedMetrics: [...degradedMetrics],
    });
    const suppressionByReason = new Map(suppressionCounts.map((item) => [item.reason, item._count._all]));
    return {
        degradedMetrics: [...degradedMetrics],
        summary: {
            unreadEmails: degradedMetrics.has("mailboxHealth")
                ? null
                : aggregateSyncedMailboxUnreadCounts(mailboxes.map((mailbox) => ({
                    connectionStatus: mailbox.connectionStatus,
                    syncStatus: mailbox.syncStatus,
                    unreadCount: null,
                }))),
            eligibleContacts: eligibleContacts.eligible,
            eligibleContactBreakdown: {
                inactive: eligibleContacts.inactive,
                missingConsent: eligibleContacts.missingConsent,
                suppressed: eligibleContacts.suppressed,
                invalidAddress: eligibleContacts.invalidAddress,
                duplicateListMemberships: eligibleContacts.duplicateListMemberships,
            },
            suppressedContacts,
            campaignsThisMonth,
            sendingCampaigns,
            submittedToday,
            providerDailyLimit: sendLimits.dailySendLimit,
            userQuotas,
            workerStatus,
        },
        sendingHistory,
        runningCampaign: activeCampaign ? {
            id: activeCampaign.id,
            name: activeCampaign.name,
            sender: activeCampaign.mailbox?.email ?? "No mailbox",
            ratePerMinute: sendLimits.ratePerMinute,
            eligible: counts.recipients,
            queued: counts.queued,
            submitted: counts.submitted,
            failed: counts.failed,
        } : null,
        attentionItems,
        mailboxHealth: mailboxes.map((mailbox) => ({
            id: mailbox.id,
            address: mailbox.email,
            lastVerifiedAt: mailbox.lastVerifiedAt?.toISOString() ?? null,
            lastSyncAt: mailbox.lastSyncAt?.toISOString() ?? null,
            unread: null,
            status: mailbox.connectionStatus,
            syncStatus: mailbox.syncStatus,
            verificationScope: mailbox.connectionStatus === "CONNECTED" ? "UNKNOWN" : null,
        })),
        suppressionSummary: {
            total: suppressedContacts,
            unsubscribed: suppressionByReason.get("UNSUBSCRIBE") ?? 0,
            bounced: suppressionByReason.get("BOUNCE") ?? 0,
            invalid: suppressionByReason.get("INVALID") ?? 0,
            complaint: suppressionByReason.get("COMPLAINT") ?? 0,
            manual: suppressionByReason.get("MANUAL") ?? 0,
            unsubscribesLast30Days,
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
    const snapshot = await databaseOperation(() => prisma.$transaction(async (transaction) => {
        const settings = await transaction.mailHubSettings.findUnique({
            where: { organizationId },
            select: { verificationMode: true },
        });
        const verificationMode = settings?.verificationMode ?? "WARN";
        const targetCount = await transaction.contact.count({
            where: { organizationId, ...listMembership, status: { not: "ARCHIVED" } },
        });
        let cursor: string | undefined;
        let eligibleRecipients = 0;
        let unverifiedRecipients = 0;
        const reasonBreakdown = emptyRecipientEligibilityBreakdown();
        let sample: {
            email: string;
            name: string | null;
            firstName: string | null;
            lastName: string | null;
            company: string | null;
        } | null = null;
        while (true) {
            const contacts = await transaction.contact.findMany({
                where: { organizationId, ...listMembership, status: { not: "ARCHIVED" } },
                orderBy: { id: "asc" },
                take: CAMPAIGN_SNAPSHOT_BATCH_SIZE,
                ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
                select: {
                    id: true,
                    email: true,
                    source: true,
                    emailVerifiedAt: true,
                    name: true,
                    firstName: true,
                    lastName: true,
                    company: true,
                    status: true,
                    marketingConsentAt: true,
                    suppressions: {
                        where: { organizationId },
                        select: { id: true },
                    },
                },
            });
            for (const contact of contacts) {
                const eligibility = evaluateRecipientEligibility({
                    id: contact.id,
                    email: contact.email,
                    source: contact.source,
                    status: contact.status,
                    marketingConsentAt: contact.marketingConsentAt,
                    emailVerifiedAt: contact.emailVerifiedAt,
                    suppressed: contact.suppressions.length > 0,
                }, verificationMode);
                if (
                    !contact.emailVerifiedAt &&
                    (eligibility.eligible || eligibility.reason === "EMAIL_NOT_VERIFIED")
                ) {
                    unverifiedRecipients += 1;
                }
                if (!eligibility.eligible) {
                    reasonBreakdown[eligibility.reason] += 1;
                    continue;
                }
                eligibleRecipients += 1;
                if (!sample || contact.email.localeCompare(sample.email) < 0) sample = contact;
            }
            if (contacts.length < CAMPAIGN_SNAPSHOT_BATCH_SIZE) break;
            cursor = contacts[contacts.length - 1].id;
        }
        return {
            total: targetCount,
            eligible: eligibleRecipients,
            sample,
            verificationMode,
            unverifiedRecipients,
            reasonBreakdown,
        };
    }, { maxWait: 10_000, timeout: 180_000 }));
    const { total, eligible, sample, verificationMode, unverifiedRecipients, reasonBreakdown } = snapshot;
    const variables = {
        email: sample?.email ?? "",
        firstName: sample?.firstName ?? splitContactName(sample?.name).firstName ?? "",
        lastName: sample?.lastName ?? splitContactName(sample?.name).lastName ?? "",
        company: sample?.company ?? "",
    };
    const rendered = renderCampaignEmail(
        campaign.emailTemplate,
        campaign.subjectLine,
        variables,
        "https://example.invalid/unsubscribe?token=preview",
    );
    return {
        id: campaign.id,
        subject: rendered.subject,
        bodyHtml: rendered.html,
        bodyText: rendered.text,
        previewRecipient: sample?.email ?? null,
        eligibleRecipients: eligible,
        excludedRecipients: total - eligible,
        verificationMode,
        unverifiedRecipients,
        reasonBreakdown,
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
    await validateCampaignReferences(organizationId, {
        templateId: undefined,
        mailboxId: campaign.mailboxId,
        listIds: [],
    });
    assertCampaignQueueRequirements({
        mailboxId: campaign.mailboxId,
        listCount: campaign.selectedLists.length,
        subjectLine: campaign.subjectLine ?? campaign.emailTemplate?.subject ?? null,
        bodyHtml: campaign.emailTemplate?.bodyHtml ?? null,
    });
    const schedule = scheduledAt ?? campaign.scheduledAt ?? undefined;
    if (schedule && schedule.getTime() <= Date.now()) {
        throw appError(status.BAD_REQUEST, "Campaign schedule must be in the future.");
    }
    await assertCampaignQueueAvailable();
    const nextStatus = schedule ? "SCHEDULED" : "QUEUED";
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const currentCampaign = await transaction.campaign.findFirst({
            where: { id: campaignId, organizationId, status: "DRAFT" },
            select: {
                selectedLists: { select: { listId: true } },
            },
        });
        if (!currentCampaign) throw appError(status.CONFLICT, "Campaign was already queued or changed.");
        const listIds = currentCampaign.selectedLists.map(({ listId }) => listId);
        const settings = await transaction.mailHubSettings.findUnique({
            where: { organizationId },
            select: { verificationMode: true },
        });
        const verificationMode = settings?.verificationMode ?? "WARN";
        const snapshotQueuedAt = new Date();
        await createCampaignSnapshot({
            countTargetContacts: () => transaction.contact.count({
                where: {
                    organizationId,
                    status: { not: "ARCHIVED" },
                    listMemberships: { some: { listId: { in: listIds } } },
                },
            }),
            findTargetContacts: async (cursor, limit) => {
                const contacts = await transaction.contact.findMany({
                    where: {
                        organizationId,
                        status: { not: "ARCHIVED" },
                        listMemberships: { some: { listId: { in: listIds } } },
                    },
                    orderBy: { id: "asc" },
                    take: limit,
                    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
                    select: {
                        id: true,
                        email: true,
                        source: true,
                        status: true,
                        marketingConsentAt: true,
                        emailVerifiedAt: true,
                        suppressions: {
                            where: { organizationId },
                            select: { id: true },
                        },
                    },
                });
                return contacts.map((contact) => ({
                    ...contact,
                    suppressed: contact.suppressions.length > 0,
                }));
            },
            createRecipients: async (contacts) => {
                const contactIds = contacts.map(({ id }) => id);
                await transaction.campaignRecipient.createMany({
                    data: contacts.map(({ id }) => ({
                        campaignId,
                        contactId: id,
                        status: "QUEUED",
                        queuedAt: snapshotQueuedAt,
                    })),
                    skipDuplicates: true,
                });
                return transaction.campaignRecipient.findMany({
                    where: {
                        campaignId,
                        campaign: { organizationId },
                        contactId: { in: contactIds },
                        status: "QUEUED",
                    },
                    select: { id: true },
                });
            },
            enqueueRecipients: async (recipientIds) => {
                await transaction.campaignOutbox.createMany({
                    data: recipientIds.map((recipientId) => ({
                        campaignId,
                        recipientId,
                        idempotencyKey: `recipient-${recipientId}`,
                        type: "SEND_RECIPIENT",
                        availableAt: schedule ?? new Date(),
                    })),
                    skipDuplicates: true,
                });
            },
            setSkippedCount: async (count) => {
                await transaction.campaign.update({
                    where: { id: campaignId, organizationId },
                    data: { skippedCount: count },
                });
            },
        } satisfies CampaignSnapshotTransaction, verificationMode);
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
    }, { maxWait: 10_000, timeout: 180_000 }), "Campaign has already been queued.");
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
                campaign: { organizationId },
                status: { in: ["PENDING", "QUEUED", "PROCESSING", "RETRYING"] },
            },
            data: { status: "CANCELED", lastErrorCode: "CAMPAIGN_CANCELED" },
        });
        await transaction.campaignOutbox.updateMany({
            where: {
                campaignId,
                campaign: { organizationId },
                status: { in: ["PENDING", "PROCESSING"] },
            },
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
    await assertCampaignQueueAvailable();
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

export function createContactEmailVerificationToken(): { token: string; tokenHash: string } {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    return { token, tokenHash };
}

export function isContactEmailVerificationChallengeActive(
    challenge: { expiresAt: Date; usedAt: Date | null; revokedAt: Date | null },
    now = Date.now(),
): boolean {
    return challenge.usedAt === null &&
        challenge.revokedAt === null &&
        challenge.expiresAt.getTime() > now;
}

export interface ContactEmailVerificationChallengeRevocationCommand {
    where: {
        contactId: string;
        usedAt: null;
        revokedAt: null;
        expiresAt: { gt: Date };
    };
    data: { revokedAt: Date };
}

export async function revokeActiveContactEmailVerificationChallenges(
    contactId: string,
    now: Date,
    updateMany: (command: ContactEmailVerificationChallengeRevocationCommand) => Promise<unknown>,
): Promise<void> {
    await updateMany({
        where: {
            contactId,
            usedAt: null,
            revokedAt: null,
            expiresAt: { gt: now },
        },
        data: { revokedAt: now },
    });
}

export function assertContactEmailVerificationResendAllowed(
    lastChallengeCreatedAt: Date | null,
    now: Date,
): void {
    if (
        lastChallengeCreatedAt &&
        now.getTime() - lastChallengeCreatedAt.getTime() < CONTACT_EMAIL_VERIFICATION_RESEND_COOLDOWN_MS
    ) {
        throw appError(status.TOO_MANY_REQUESTS, "Please wait a moment before resending");
    }
}

export function contactEmailVerificationUpdateData(verifiedAt: Date): { emailVerifiedAt: Date } {
    return { emailVerifiedAt: verifiedAt };
}

function contactEmailVerificationPageUrl(token: string): string {
    const origin = validateCampaignPublicOrigin(
        envVars.MAILHUB_PUBLIC_URL,
        "Contact email verification page URL",
        envVars,
    );
    const url = new URL("/contact-verification", origin);
    url.searchParams.set("token", token);
    return url.toString();
}

export async function requestContactEmailVerification(
    organizationId: string,
    contactId: string,
): Promise<{ sent: boolean; alreadyVerified: boolean }> {
    await requireOrganization(organizationId);
    const settings = await databaseOperation(() => prisma.mailHubSettings.findUnique({
        where: { organizationId },
        select: { defaultMailboxId: true },
    }));
    const defaultMailboxId = settings?.defaultMailboxId;
    if (!defaultMailboxId) {
        throw appError(status.CONFLICT, "Set an organization default mailbox before sending verification emails.");
    }
    const mailbox = await databaseOperation(() => prisma.mailbox.findFirst({
        where: { id: defaultMailboxId, organizationId },
        select: { id: true },
    }));
    if (!mailbox) {
        throw appError(status.CONFLICT, "The organization default mailbox is unavailable.");
    }
    const { token, tokenHash } = createContactEmailVerificationToken();
    const verificationUrl = contactEmailVerificationPageUrl(token);
    const now = new Date();
    const challenge = await databaseOperation(() => prisma.$transaction(async (transaction) => {
        const contacts = await transaction.$queryRaw<Array<{
            id: string;
            email: string;
            status: string;
            emailVerifiedAt: Date | null;
        }>>`
            SELECT "id", "email", "status", "emailVerifiedAt"
            FROM "contact"
            WHERE "id" = ${contactId} AND "organizationId" = ${organizationId}
            FOR UPDATE
        `;
        const contact = contacts[0];
        if (!contact) throw appError(status.NOT_FOUND, "Contact not found.");
        if (contact.emailVerifiedAt) return { alreadyVerified: true as const, email: contact.email };
        if (contact.status !== "ACTIVE") {
            throw appError(status.CONFLICT, "Only active contacts can receive verification emails.");
        }
        if (!isValidCampaignEmail(contact.email)) {
            throw appError(status.BAD_REQUEST, "The contact email address is invalid.");
        }
        const suppression = await transaction.suppression.findUnique({
            where: {
                organizationId_email: {
                    organizationId,
                    email: contact.email,
                },
            },
            select: { id: true },
        });
        if (suppression) {
            throw appError(status.CONFLICT, "Suppressed contacts cannot receive verification emails.");
        }
        const latestChallenge = await transaction.contactEmailVerification.findFirst({
            where: { contactId },
            orderBy: { createdAt: "desc" },
            select: { createdAt: true },
        });
        assertContactEmailVerificationResendAllowed(latestChallenge?.createdAt ?? null, now);
        const recentRequests = await transaction.contactEmailVerification.count({
            where: {
                contactId,
                createdAt: { gte: new Date(now.getTime() - CONTACT_EMAIL_VERIFICATION_REQUEST_WINDOW_MS) },
            },
        });
        if (recentRequests >= CONTACT_EMAIL_VERIFICATION_REQUEST_LIMIT) {
            throw appError(status.TOO_MANY_REQUESTS, "Verification email limit reached. Try again later.");
        }
        await transaction.contactEmailVerification.updateMany({
            where: {
                contactId,
                usedAt: null,
                revokedAt: null,
                expiresAt: { gt: now },
            },
            data: { revokedAt: now },
        });
        await transaction.contactEmailVerification.create({
            data: {
                contactId,
                tokenHash,
                expiresAt: new Date(now.getTime() + CONTACT_EMAIL_VERIFICATION_LIFETIME_MS),
            },
        });
        return { alreadyVerified: false as const, email: contact.email };
    }));
    if (challenge.alreadyVerified) return { sent: false, alreadyVerified: true };

    await MailboxEmailService.send(organizationId, mailbox.id, {
        mode: "new",
        to: [challenge.email],
        cc: [],
        bcc: [],
        subject: "Verify your email address",
        text: `Confirm your email address by opening this link: ${verificationUrl}\n\nThe link expires in 24 hours. If you did not request this, you can ignore this email.`,
        html: `<p>Confirm your email address using the link below.</p><p><a href="${verificationUrl}">Verify email address</a></p><p>This link expires in 24 hours. If you did not request this, you can ignore this email.</p>`,
        attachments: [],
    }, { saveToSent: false });
    return { sent: true, alreadyVerified: false };
}

export async function getPublicContactEmailVerificationPreview(
    token: string,
): Promise<{ contactId: string; maskedEmail: string; alreadyVerified: boolean }> {
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const record = await databaseOperation(() => prisma.contactEmailVerification.findUnique({
        where: { tokenHash },
        select: {
            contactId: true,
            expiresAt: true,
            usedAt: true,
            revokedAt: true,
            contact: { select: { email: true, emailVerifiedAt: true } },
        },
    }));
    if (!record) throw appError(status.NOT_FOUND, "Verification link is invalid or expired.");
    const alreadyVerified = record.contact.emailVerifiedAt !== null;
    if (!alreadyVerified && !isContactEmailVerificationChallengeActive(record)) {
        throw appError(status.NOT_FOUND, "Verification link is invalid or expired.");
    }
    return {
        contactId: record.contactId,
        maskedEmail: maskUnsubscribeEmail(record.contact.email),
        alreadyVerified,
    };
}

export async function confirmContactEmailVerification(
    contactId: string,
    token: string,
): Promise<{ verified: true; alreadyVerified: boolean }> {
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    return databaseOperation(() => prisma.$transaction(async (transaction) => {
        const reference = await transaction.contactEmailVerification.findUnique({
            where: { tokenHash },
            select: { id: true, contactId: true },
        });
        if (!reference || reference.contactId !== contactId) {
            throw appError(status.NOT_FOUND, "Verification link is invalid or expired.");
        }
        const contacts = await transaction.$queryRaw<Array<{ emailVerifiedAt: Date | null }>>`
            SELECT "emailVerifiedAt"
            FROM "contact"
            WHERE "id" = ${contactId}
            FOR UPDATE
        `;
        const contact = contacts[0];
        if (!contact) throw appError(status.NOT_FOUND, "Verification link is invalid or expired.");
        const challenge = await transaction.contactEmailVerification.findUnique({
            where: { id: reference.id },
            select: { expiresAt: true, usedAt: true, revokedAt: true },
        });
        if (!challenge) throw appError(status.NOT_FOUND, "Verification link is invalid or expired.");
        if (challenge.usedAt && contact.emailVerifiedAt) {
            return { verified: true as const, alreadyVerified: true };
        }
        if (!isContactEmailVerificationChallengeActive(challenge)) {
            throw appError(status.NOT_FOUND, "Verification link is invalid or expired.");
        }
        const now = new Date();
        await transaction.contactEmailVerification.update({
            where: { id: reference.id },
            data: { usedAt: now },
        });
        if (contact.emailVerifiedAt) {
            return { verified: true as const, alreadyVerified: true };
        }
        await transaction.contact.update({
            where: { id: contactId },
            data: contactEmailVerificationUpdateData(now),
            select: { id: true },
        });
        return { verified: true as const, alreadyVerified: false };
    }));
}

export function maskUnsubscribeEmail(email: string): string {
    const separator = email.lastIndexOf("@");
    if (separator <= 0 || separator === email.length - 1) return "***";
    const local = email.slice(0, separator);
    const domainParts = email.slice(separator + 1).split(".");
    const domainName = domainParts.shift() ?? "";
    const suffix = domainParts.length ? `.${domainParts.join(".")}` : "";
    return `${local[0]}***@${domainName[0] ?? "*"}***${suffix}`;
}

export function unsubscribeTokenDisposition(
    record: { expiresAt: Date; usedAt: Date | null } | null,
    now = Date.now(),
): "invalid" | "confirm" | "already-unsubscribed" {
    if (!record) return "invalid";
    if (record.usedAt) return "already-unsubscribed";
    return record.expiresAt.getTime() <= now ? "invalid" : "confirm";
}

export async function getPublicUnsubscribePreview(
    token: string,
): Promise<{ maskedEmail: string; alreadyUnsubscribed: boolean }> {
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const record = await databaseOperation(() => prisma.unsubscribeToken.findUnique({
        where: { tokenHash },
        select: {
            expiresAt: true,
            usedAt: true,
            contact: { select: { email: true } },
        },
    }));
    const disposition = unsubscribeTokenDisposition(record);
    if (disposition === "invalid" || !record) {
        throw appError(status.NOT_FOUND, "Unsubscribe link is invalid or expired.");
    }
    return {
        maskedEmail: maskUnsubscribeEmail(record.contact.email),
        alreadyUnsubscribed: disposition === "already-unsubscribed",
    };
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
    const disposition = unsubscribeTokenDisposition(record);
    if (disposition === "invalid" || !record) {
        throw appError(status.NOT_FOUND, "Unsubscribe link is invalid or expired.");
    }
    recordAudit({
        organizationId: record.organizationId,
        action: "public_unsubscribe.processed",
        entityType: "contact",
        entityId: record.contactId,
    });
    if (disposition === "already-unsubscribed") return { unsubscribed: true };
    await databaseOperation(() => prisma.$transaction(async (transaction) => {
        const claimed = await transaction.unsubscribeToken.updateMany({
            where: {
                id: record.id,
                organizationId: record.organizationId,
                usedAt: null,
                expiresAt: { gt: new Date() },
            },
            data: { usedAt: new Date() },
        });
        if (claimed.count === 0) {
            const current = await transaction.unsubscribeToken.findFirst({
                where: { id: record.id, organizationId: record.organizationId },
                select: { usedAt: true },
            });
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
