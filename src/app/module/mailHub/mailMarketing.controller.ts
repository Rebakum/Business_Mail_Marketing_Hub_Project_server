import { Request, Response } from "express";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { catchAsync } from "@/app/shared/catchAsync";
import { sendResponse } from "@/app/utils/sendResponse";
import {
    campaignInputSchema,
    campaignListQuerySchema,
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
} from "./mailMarketing.validation";
import * as MarketingService from "./mailMarketing.service";
import { mailHubSettingsInputSchema } from "./mailHubSettings.validation";
import { MailHubSettingsService } from "./mailHubSettings.service";
import { CampaignTestEmailService } from "./campaignTestEmail";
import { CampaignDetailsService } from "./campaignDetails.service";

function getPathId(value: string | string[] | undefined, fieldName: string): string {
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        throw new AppError(status.BAD_REQUEST, `${fieldName} is invalid.`);
    }
    return value;
}

function respond(res: Response, result: unknown, message: string, code: number = status.OK) {
    sendResponse(res, { httpStatusCode: code, success: true, message, result });
}

export const MailMarketingController = {
    getSettings: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        respond(res, await MailHubSettingsService.get(organizationId), "Mail Hub settings retrieved successfully.");
    }),

    putSettings: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = mailHubSettingsInputSchema.parse(req.body);
        respond(res, await MailHubSettingsService.put(organizationId, input), "Mail Hub settings updated successfully.");
    }),

    getDashboard: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        respond(res, await MarketingService.getDashboardData(organizationId), "Mail Hub dashboard retrieved successfully.");
    }),

    listContacts: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const query = contactListQuerySchema.parse(req.query);
        respond(res, await MarketingService.listContacts(organizationId, query), "Contacts retrieved successfully.");
    }),

    exportContacts: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const query = contactListQuerySchema.pick({ search: true, status: true, listId: true }).parse(req.query);
        const csv = await MarketingService.exportContactsCsv(organizationId, query);
        res
            .status(status.OK)
            .setHeader("Content-Disposition", 'attachment; filename="contacts.csv"')
            .type("text/csv; charset=utf-8")
            .send(csv);
    }),

    createContact: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = contactInputSchema.parse(req.body);
        respond(res, await MarketingService.createContact(organizationId, input), "Contact created successfully.", status.CREATED);
    }),

    updateContact: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const contactId = getPathId(req.params.contactId, "Contact ID");
        const input = contactUpdateSchema.parse(req.body);
        respond(res, await MarketingService.updateContact(organizationId, contactId, input), "Contact updated successfully.");
    }),

    archiveContact: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const contactId = getPathId(req.params.contactId, "Contact ID");
        await MarketingService.archiveContact(organizationId, contactId);
        respond(res, null, "Contact archived successfully.");
    }),

    importContacts: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = csvImportSchema.parse(req.body);
        respond(res, await MarketingService.importContacts(organizationId, input.csv), "CSV import completed.");
    }),

    listContactLists: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        respond(res, await MarketingService.listContactLists(organizationId), "Contact lists retrieved successfully.");
    }),

    createContactList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const input = contactListInputSchema.parse(req.body);
        respond(res, await MarketingService.createContactList(organizationId, input.name), "Contact list created successfully.", status.CREATED);
    }),

    updateContactList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const listId = getPathId(req.params.listId, "List ID");
        const input = contactListInputSchema.parse(req.body);
        respond(res, await MarketingService.updateContactList(organizationId, listId, input.name), "Contact list updated successfully.");
    }),

    deleteContactList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const listId = getPathId(req.params.listId, "List ID");
        await MarketingService.deleteContactList(organizationId, listId);
        respond(res, null, "Contact list deleted successfully.");
    }),

    addContactsToList: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const listId = getPathId(req.params.listId, "List ID");
        const input = contactListMembersSchema.parse(req.body);
        respond(res, await MarketingService.addContactsToList(organizationId, listId, input.contactIds), "Contacts assigned to the list.");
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
        respond(res, await MarketingService.createCampaign(organizationId, req.user!.userId, input), "Campaign created successfully.", status.CREATED);
    }),

    updateCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const input = campaignUpdateSchema.parse(req.body);
        respond(res, await MarketingService.updateCampaign(organizationId, campaignId, input), "Campaign updated successfully.");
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
            await CampaignDetailsService.listRecipients(organizationId, campaignId, query),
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
        respond(
            res,
            await CampaignDetailsService.retryFailed(organizationId, campaignId),
            "Failed campaign recipients queued for retry.",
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
        respond(res, await MarketingService.queueCampaign(organizationId, campaignId, input.scheduledAt), "Campaign added to the durable delivery outbox.", status.ACCEPTED);
    }),

    sendCampaignTestEmail: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        const input = campaignTestEmailSchema.parse(req.body);
        respond(
            res,
            await CampaignTestEmailService.send(organizationId, campaignId, input.to),
            "Test email submitted.",
            status.ACCEPTED,
        );
    }),

    cancelCampaign: catchAsync(async (req: Request, res: Response) => {
        const organizationId = getPathId(req.params.organizationId, "Organization ID");
        const campaignId = getPathId(req.params.campaignId, "Campaign ID");
        campaignCancelSchema.parse(req.body ?? {});
        respond(res, await MarketingService.cancelCampaign(organizationId, campaignId), "Campaign canceled.");
    }),

    unsubscribe: catchAsync(async (req: Request, res: Response) => {
        const input = publicUnsubscribeSchema.parse({
            token: req.query.token ?? req.body?.token,
        });
        respond(res, await MarketingService.publicUnsubscribe(input.token), "Unsubscribe request processed.");
    }),
};
