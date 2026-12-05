import { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { envVars } from "@/app/config/env";
import { catchAsync } from "@/app/shared/catchAsync";
import { sendResponse } from "@/app/utils/sendResponse";
import {
    campaignInputSchema,
    campaignListQuerySchema,
    campaignAnalyticsQuerySchema,
    campaignCancelSchema,
    campaignQueueSchema,
    campaignTestEmailSchema,
    campaignRecipientsQuerySchema,
    retryFailedCampaignSchema,
    campaignUpdateSchema,
    contactInputSchema,
    contactListInputSchema,
    contactListMembersSchema,
    contactListQuerySchema,
    contactUpdateSchema,
    csvImportSchema,
    emailTemplateInputSchema,
    emailTemplateUpdateSchema,
    publicUnsubscribeSchema,
    suppressionInputSchema,
    suppressionListQuerySchema,
    suppressionRemovalSchema,
} from "./mailMarketing.validation";
import * as MarketingService from "./mailMarketing.service";
import { mailHubSettingsInputSchema } from "./mailHubSettings.validation";
import { MailHubSettingsService } from "./mailHubSettings.service";
import { isCustomerMailHubLimitInputAllowed } from "./mailHubSettings.validation";
import { usesCustomerMailHubLimits } from "./mailHubSendLimits";
import { CampaignTestEmailService } from "./campaignTestEmail";
import { CampaignDetailsService } from "./campaignDetails.service";
import { recordAudit } from "./auditLog";
import { auditLogQuerySchema, listAuditLogs } from "./auditLog.service";
import * as SuppressionService from "./suppression.service";
import { createWorkspaceNotification } from "./notification.service";

function getPathId(value: string | string[] | undefined, fieldName: string): string {
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        throw new AppError(status.BAD_REQUEST, `${fieldName} is invalid.`);
    }
    return value;
}

function respond(res: Response, result: unknown, message: string, code: number = status.OK) {
    sendResponse(res, { httpStatusCode: code, success: true, message, result });
}

function audit(
    req: Request,
    organizationId: string,
    action: string,
    entityType: string,
    entityId?: string,
    metadata?: Record<string, unknown>,
    note?: string,
): void {
    recordAudit({
        organizationId,
        actorUserId: req.user?.userId ?? null,
        action,
        entityType,
        entityId,
        metadata,
        ipAddress: req.ip,
        note,
    });
}

export const MailMarketingController = {
    listAuditLogs: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const query = auditLogQuerySchema.parse(req.query);
        respond(res, await listAuditLogs(organizationId, query), "Activity log retrieved successfully.");
    }),

    getSettings: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const customerDefaults = usesCustomerMailHubLimits(req.user)
            ? {
                dailySendLimit: envVars.MAILHUB_DEFAULT_DAILY_SEND_LIMIT,
                ratePerMinute: envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
            }
            : undefined;
        respond(
            res,
            await MailHubSettingsService.get(organizationId, customerDefaults),
            "Mail Hub settings retrieved successfully.",
        );
    }),

    putSettings: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = mailHubSettingsInputSchema.parse(req.body);
        if (
            usesCustomerMailHubLimits(req.user) &&
            !isCustomerMailHubLimitInputAllowed(input, {
                dailySendLimit: envVars.MAILHUB_DEFAULT_DAILY_SEND_LIMIT,
                ratePerMinute: envVars.MAILHUB_DEFAULT_RATE_PER_MINUTE,
            })
        ) {
            throw new AppError(
                status.BAD_REQUEST,
                "Customer campaign limits must be set and cannot exceed the configured workspace defaults.",
            );
        }
        const result = await MailHubSettingsService.put(organizationId, input);
        audit(req, organizationId, "settings.updated", "settings", organizationId);
        respond(res, result, "Mail Hub settings updated successfully.");
    }),

    getDashboard: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        respond(
            res,
            await MarketingService.getDashboardData(organizationId, {
                userId: req.user!.userId,
                isCustomerWorkspace: usesCustomerMailHubLimits(req.user),
            }),
            "Mail Hub dashboard retrieved successfully.",
        );
    }),

    getCampaignAnalytics: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const query = campaignAnalyticsQuerySchema.parse(req.query);
        respond(
            res,
            await MarketingService.getCampaignAnalytics(organizationId, query),
            "Campaign analytics retrieved successfully.",
        );
    }),

    listContacts: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const query = contactListQuerySchema.parse(req.query);
        respond(res, await MarketingService.listContacts(organizationId, query), "Contacts retrieved successfully.");
    }),

    listSuppressions: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const query = suppressionListQuerySchema.parse(req.query);
        respond(res, await SuppressionService.listSuppressions(organizationId, query), "Suppression list retrieved successfully.");
    }),

    addSuppression: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = suppressionInputSchema.parse(req.body);
        const result = await SuppressionService.addSuppression(organizationId, input);
        audit(
            req,
            organizationId,
            `suppression.added.${input.reason.toLowerCase()}`,
            "suppression",
            result.id,
            { suppressionId: result.id, ...(result.contactId ? { contactId: result.contactId } : {}) },
        );
        if (result.contactStatusChanged && result.contactId) {
            audit(req, organizationId, "contact.status_changed", "contact", result.contactId);
        }
        respond(res, result, "Address added to the suppression list.", status.CREATED);
    }),

    removeSuppression: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const suppressionId = getPathId(req.params.suppressionId, "Suppression ID");
        const input = suppressionRemovalSchema.parse(req.body ?? {});
        const result = await SuppressionService.removeSuppression(organizationId, suppressionId, input);
        audit(
            req,
            organizationId,
            `suppression.removed.${result.reason.toLowerCase()}`,
            "suppression",
            result.id,
            { suppressionId: result.id, ...(result.contactId ? { contactId: result.contactId } : {}) },
            result.reason === "UNSUBSCRIBE" ? input.note : undefined,
        );
        if (result.contactStatusChanged && result.contactId) {
            audit(req, organizationId, "contact.status_changed", "contact", result.contactId);
        }
        respond(res, null, "Suppression removed successfully.");
    }),

    exportContacts: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const query = contactListQuerySchema.pick({
            search: true,
            status: true,
            listId: true,
            verification: true,
        }).parse(req.query);
        const csv = await MarketingService.exportContactsCsv(organizationId, query);
        audit(req, organizationId, "contacts.exported", "contact");
        res
            .status(status.OK)
            .setHeader("Content-Disposition", 'attachment; filename="contacts.csv"')
            .type("text/csv; charset=utf-8")
            .send(csv);
    }),

    createContact: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = contactInputSchema.parse(req.body);
        const result = await MarketingService.createContact(organizationId, input);
        audit(req, organizationId, "contact.created", "contact", result.id);
        respond(res, result, "Contact created successfully.", status.CREATED);
    }),

    updateContact: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const contactId = getPathId(req.params.contactId, "Contact ID");
        const input = contactUpdateSchema.parse(req.body);
        const result = await MarketingService.updateContact(organizationId, contactId, input);
        audit(req, organizationId, "contact.updated", "contact", contactId);
        respond(res, result, "Contact updated successfully.");
    }),

    requestContactEmailVerification: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const contactId = getPathId(req.params.contactId, "Contact ID");
        const result = await MarketingService.requestContactEmailVerification(organizationId, contactId);
        audit(req, organizationId, "contact.email_verification.requested", "contact", contactId);
        respond(res, result, result.alreadyVerified
            ? "Contact email is already verified."
            : "Verification email sent.", result.alreadyVerified ? status.OK : status.ACCEPTED);
    }),

    archiveContact: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const contactId = getPathId(req.params.contactId, "Contact ID");
        await MarketingService.archiveContact(organizationId, contactId);
        audit(req, organizationId, "contact.archived", "contact", contactId);
        respond(res, null, "Contact archived successfully.");
    }),

    importContacts: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const importId = req.requestId ?? randomUUID();
        let result: Awaited<ReturnType<typeof MarketingService.importContacts>>;
        try {
            const input = csvImportSchema.parse(req.body);
            result = await MarketingService.importContacts(organizationId, input.csv);
        } catch (error) {
            await createWorkspaceNotification({
                userId: req.user!.userId,
                organizationId,
                type: "CONTACT_IMPORT_FAILED",
                dedupeKey: `contacts.import.failed.${importId}`,
                resourceType: "contacts",
            });
            throw error;
        }
        const type = result.created === 0
            ? "CONTACT_IMPORT_FAILED"
            : result.duplicates > 0 || result.invalid > 0
                ? "CONTACT_IMPORT_PARTIAL"
                : "CONTACT_IMPORT_SUCCEEDED";
        await createWorkspaceNotification({
            userId: req.user!.userId,
            organizationId,
            type,
            dedupeKey: `contacts.import.${importId}`,
            resourceType: "contacts",
            body: result.created === 0
                ? `No contacts were imported. ${result.duplicates} duplicate and ${result.invalid} invalid rows were skipped.`
                : `${result.created} contacts imported; ${result.duplicates} duplicates and ${result.invalid} invalid rows were skipped.`,
        });
        audit(req, organizationId, "contacts.imported", "contact", undefined, {
            createdCount: result.created,
            duplicateCount: result.duplicates,
            invalidCount: result.invalid,
        });
        respond(res, result, "CSV import completed.");
    }),

    listContactLists: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        respond(res, await MarketingService.listContactLists(organizationId), "Contact lists retrieved successfully.");
    }),

    createContactList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = contactListInputSchema.parse(req.body);
        const result = await MarketingService.createContactList(organizationId, input.name);
        audit(req, organizationId, "list.created", "list", result.id);
        respond(res, result, "Contact list created successfully.", status.CREATED);
    }),

    updateContactList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const listId = getPathId(req.params.listId, "List ID");
        const input = contactListInputSchema.parse(req.body);
        const result = await MarketingService.updateContactList(organizationId, listId, input.name);
        audit(req, organizationId, "list.renamed", "list", listId);
        respond(res, result, "Contact list updated successfully.");
    }),

    deleteContactList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const listId = getPathId(req.params.listId, "List ID");
        await MarketingService.deleteContactList(organizationId, listId);
        audit(req, organizationId, "list.deleted", "list", listId);
        respond(res, null, "Contact list deleted successfully.");
    }),

    addContactsToList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const listId = getPathId(req.params.listId, "List ID");
        const input = contactListMembersSchema.parse(req.body);
        const result = await MarketingService.addContactsToList(organizationId, listId, input.contactIds);
        audit(req, organizationId, "list.members_added", "list", listId, { contactCount: input.contactIds.length });
        respond(res, result, "Contacts assigned to the list.");
    }),

    listContactsInList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const listId = getPathId(req.params.listId, "List ID");
        const query = contactListQuerySchema.parse(req.query);
        respond(res, await MarketingService.listContactsInList(organizationId, listId, query), "List contacts retrieved successfully.");
    }),

    removeContactFromList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const listId = getPathId(req.params.listId, "List ID");
        const contactId = getPathId(req.params.contactId, "Contact ID");
        await MarketingService.removeContactFromList(organizationId, listId, contactId);
        audit(req, organizationId, "list.member_removed", "list", listId, { contactId });
        respond(res, null, "Contact removed from the list.");
    }),

    listEmailTemplates: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        respond(res, await MarketingService.listEmailTemplates(organizationId), "Email templates retrieved successfully.");
    }),

    createEmailTemplate: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = emailTemplateInputSchema.parse(req.body);
        respond(res, await MarketingService.createEmailTemplate(organizationId, input), "Email template created successfully.", status.CREATED);
    }),

    updateEmailTemplate: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const templateId = getPathId(req.params.templateId, "Template ID");
        const input = emailTemplateUpdateSchema.parse(req.body);
        respond(res, await MarketingService.updateEmailTemplate(organizationId, templateId, input), "Email template updated successfully.");
    }),

    deleteEmailTemplate: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const templateId = getPathId(req.params.templateId, "Template ID");
        await MarketingService.deleteEmailTemplate(organizationId, templateId);
        respond(res, null, "Email template deleted successfully.");
    }),

    listCampaigns: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const query = campaignListQuerySchema.parse(req.query);
        respond(res, await MarketingService.listCampaigns(organizationId, query.page, query.limit), "Campaigns retrieved successfully.");
    }),

    createCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = campaignInputSchema.parse(req.body);
        const result = await MarketingService.createCampaign(organizationId, req.user!.userId, input);
        await createWorkspaceNotification({
            userId: req.user!.userId,
            organizationId,
            type: "CAMPAIGN_CREATED",
            dedupeKey: `campaign.created.${result.id}`,
            resourceType: "campaign",
            resourceId: result.id,
        });
        audit(req, organizationId, "campaign.created", "campaign", result.id);
        respond(res, result, "Campaign created successfully.", status.CREATED);
    }),

    updateCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const input = campaignUpdateSchema.parse(req.body);
        const result = await MarketingService.updateCampaign(organizationId, campaignId, input);
        audit(req, organizationId, "campaign.updated", "campaign", campaignId);
        respond(res, result, "Campaign updated successfully.");
    }),

    getCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        respond(res, await MarketingService.getCampaign(organizationId, campaignId), "Campaign retrieved successfully.");
    }),

    listCampaignRecipients: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const query = campaignRecipientsQuerySchema.parse(req.query);
        respond(
            res,
            await CampaignDetailsService.listRecipients(organizationId, campaignId, query, req.requestId),
            "Campaign recipients retrieved successfully.",
        );
    }),

    getCampaignSummary: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        respond(
            res,
            await CampaignDetailsService.getSummary(organizationId, campaignId),
            "Campaign summary retrieved successfully.",
        );
    }),

    retryFailedCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        retryFailedCampaignSchema.parse(req.body ?? {});
        const result = await CampaignDetailsService.retryFailed(organizationId, campaignId);
        if (result.retried > 0) {
            await createWorkspaceNotification({
                userId: result.createdById,
                organizationId,
                type: "CAMPAIGN_QUEUED",
                dedupeKey: `campaign.retry-queued.${campaignId}`,
                resourceType: "campaign",
                resourceId: campaignId,
                body: `${result.retried} failed recipients were queued for retry.`,
            });
        }
        audit(req, organizationId, "campaign.retry_failed", "campaign", campaignId);
        respond(
            res,
            { retried: result.retried },
            "Failed campaign recipients queued for retry.",
            status.ACCEPTED,
        );
    }),

    retryCampaignRecipient: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const recipientId = getPathId(req.params.recipientId, "Recipient ID");
        retryFailedCampaignSchema.parse(req.body ?? {});
        const result = await CampaignDetailsService.retryRecipient(organizationId, campaignId, recipientId);
        audit(req, organizationId, "campaign.recipient.retry", "campaign-recipient", recipientId);
        respond(
            res,
            { retried: result.retried },
            "Campaign recipient queued for retry.",
            status.ACCEPTED,
        );
    }),

    previewCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        respond(res, await MarketingService.previewCampaign(organizationId, campaignId), "Campaign preview and validation completed.");
    }),

    queueCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const input = campaignQueueSchema.parse(req.body ?? {});
        const result = await MarketingService.queueCampaign(organizationId, campaignId, input.scheduledAt);
        await createWorkspaceNotification({
            userId: req.user!.userId,
            organizationId,
            type: "CAMPAIGN_QUEUED",
            dedupeKey: `campaign.queued.${campaignId}`,
            resourceType: "campaign",
            resourceId: campaignId,
        });
        audit(req, organizationId, "campaign.queued", "campaign", campaignId);
        respond(res, result, "Campaign added to the durable delivery outbox.", status.ACCEPTED);
    }),

    sendCampaignTestEmail: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const input = campaignTestEmailSchema.parse(req.body);
        const result = await CampaignTestEmailService.send(organizationId, campaignId, input.to);
        audit(req, organizationId, "campaign.test_sent", "campaign", campaignId);
        respond(
            res,
            result,
            "Test email submitted.",
            status.ACCEPTED,
        );
    }),

    cancelCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        campaignCancelSchema.parse(req.body ?? {});
        const result = await MarketingService.cancelCampaign(organizationId, campaignId);
        audit(req, organizationId, "campaign.canceled", "campaign", campaignId);
        respond(res, result, "Campaign canceled.");
    }),

    pauseCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const result = await MarketingService.pauseCampaign(organizationId, campaignId);
        audit(req, organizationId, "campaign.paused", "campaign", campaignId);
        respond(res, result, "Campaign paused.");
    }),

    resumeCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const result = await MarketingService.resumeCampaign(organizationId, campaignId);
        audit(req, organizationId, "campaign.resumed", "campaign", campaignId);
        respond(res, result, "Campaign resumed.");
    }),

    unsubscribe: catchAsync(async (req: Request, res: Response) => {
        const input = publicUnsubscribeSchema.parse({
            token: req.query.token ?? req.body?.token,
        });
        respond(res, await MarketingService.publicUnsubscribe(input.token), "Unsubscribe request processed.");
    }),

    getUnsubscribePreview: catchAsync(async (req: Request, res: Response) => {
        const input = publicUnsubscribeSchema.parse({ token: req.query.token });
        respond(
            res,
            await MarketingService.getPublicUnsubscribePreview(input.token),
            "Unsubscribe preferences retrieved.",
        );
    }),

    getContactEmailVerificationPreview: catchAsync(async (req: Request, res: Response) => {
        const input = publicUnsubscribeSchema.parse({ token: req.query.token });
        respond(
            res,
            await MarketingService.getPublicContactEmailVerificationPreview(input.token),
            "Email verification details retrieved.",
        );
    }),

    confirmContactEmailVerification: catchAsync(async (req: Request, res: Response) => {
        const contactId = getPathId(req.params.contactId, "Contact ID");
        const input = publicUnsubscribeSchema.parse({ token: req.body?.token });
        respond(
            res,
            await MarketingService.confirmContactEmailVerification(contactId, input.token),
            "Email address verified.",
        );
    }),
};
